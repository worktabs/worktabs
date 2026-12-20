//! End-to-end tests against local servers: the core in-process for the proxy paths, and the
//! built binary for the line protocol.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::Receiver;

use worktabs_core::core::{Core, MAX_UNAUTHENTICATED, OUT_QUEUE};

const TOKEN_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

struct Harness {
    events: Receiver<Value>,
    port: u16,
    token: String,
}

async fn harness(upstream: Option<String>) -> Harness {
    let (tx, events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::new(tx);
    let port = open(&core, "wt-a", TOKEN_A, upstream).await;
    Harness {
        port,
        token: TOKEN_A.to_string(),
        events,
    }
}

async fn open(core: &Arc<Core>, scope: &str, token: &str, upstream: Option<String>) -> u16 {
    let line = serde_json::json!({ "id": 1, "op": "openScope", "scope": scope, "token": token, "upstream": upstream });
    let reply = core.handle_line(&line.to_string()).await;
    assert_eq!(reply["ok"], true, "{reply}");
    reply["port"].as_u64().unwrap() as u16
}

impl Harness {
    async fn finished(&mut self) -> Value {
        next_finished(&mut self.events).await
    }

    fn basic(&self) -> String {
        basic(&self.token)
    }
}

async fn next_finished(events: &mut Receiver<Value>) -> Value {
    loop {
        let e = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("an event in time")
            .expect("the channel stays open");
        if e["event"] == "finished" {
            return e;
        }
    }
}

fn basic(token: &str) -> String {
    format!("Basic {}", b64(&format!("wt:{token}")))
}

/// A listener that fails the test if the proxy ever connects to it.
async fn untouched() -> (TcpListener, u16) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    (l, port)
}

async fn assert_untouched(l: &TcpListener) {
    assert!(
        tokio::time::timeout(Duration::from_millis(200), l.accept())
            .await
            .is_err(),
        "a refused request must never be relayed"
    );
}

fn b64(text: &str) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in text.as_bytes().chunks(3) {
        let n = ((c[0] as u32) << 16)
            | ((*c.get(1).unwrap_or(&0) as u32) << 8)
            | (*c.get(2).unwrap_or(&0) as u32);
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Echoes every byte back and closes after the client's FIN.
async fn echo_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
                let _ = w.shutdown().await;
            });
        }
    });
    port
}

/// Answers one HTTP request with the request head it received as the body.
async fn http_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut r = BufReader::new(s);
                let mut head = String::new();
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                let body = head.into_bytes();
                let mut s = r.into_inner();
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(reply.as_bytes()).await;
                let _ = s.write_all(&body).await;
                let _ = s.shutdown().await;
            });
        }
    });
    port
}

async fn read_head(s: &mut TcpStream) -> String {
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        assert_eq!(s.read(&mut b).await.unwrap(), 1);
        head.push(b[0]);
    }
    String::from_utf8(head).unwrap()
}

#[tokio::test]
async fn connect_tunnels_and_reports_bytes_and_token() {
    let echo = echo_server().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nHost: 127.0.0.1:{echo}\r\nProxy-Authorization: {}\r\n\r\nhello",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
    let mut got = [0u8; 5];
    s.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"hello", "bytes sent with the CONNECT head go first");
    s.shutdown().await.unwrap();
    let mut rest = Vec::new();
    s.read_to_end(&mut rest).await.unwrap();
    let f = h.finished().await;
    assert_eq!(f["outcome"], "ok", "{f}");
    assert_eq!(f["method"], "CONNECT");
    assert_eq!(f["scope"], "wt-a");
    assert_eq!(f["token"], "valid");
    assert_eq!(f["challenged"], false);
    assert_eq!(f["up"], 5);
    assert_eq!(f["down"], 5);
    assert_eq!(f["ip"], "127.0.0.1");
}

#[tokio::test]
async fn a_missing_token_is_challenged_and_the_retry_is_relayed_on_the_same_connection() {
    // What git (libcurl with proxy auth "any") does: ask without credentials, get a Basic
    // challenge, and send them on the same connection.
    let echo = echo_server().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(
        format!("CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nHost: 127.0.0.1:{echo}\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let head = read_head(&mut s).await;
    assert!(head.starts_with("HTTP/1.1 407 "), "{head}");
    assert!(
        head.contains("Proxy-Authenticate: Basic realm=\"worktabs\"\r\n"),
        "{head}"
    );
    assert!(head.contains("Connection: keep-alive\r\n"), "{head}");
    s.write_all(
        format!(
            "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nHost: 127.0.0.1:{echo}\r\nProxy-Authorization: {}\r\n\r\n",
            h.basic()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
    s.write_all(b"ping").await.unwrap();
    let mut got = [0u8; 4];
    s.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"ping");
    drop(s);
    let f = h.finished().await;
    assert_eq!(f["token"], "valid", "{f}");
    assert_eq!(f["challenged"], true);
    assert_eq!(f["host"], "127.0.0.1");
}

#[tokio::test]
async fn requests_that_still_lack_the_token_are_refused_and_never_relayed() {
    let (target, port) = untouched().await;
    let mut h = harness(None).await;

    // No token, and none after the challenge either.
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let ask = format!("CONNECT 127.0.0.1:{port} HTTP/1.1\r\n\r\n");
    s.write_all(ask.as_bytes()).await.unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 407"));
    s.write_all(ask.as_bytes()).await.unwrap();
    let head = read_head(&mut s).await;
    assert!(
        head.starts_with("HTTP/1.1 407") && head.contains("Connection: close"),
        "{head}"
    );
    let f = h.finished().await;
    assert_eq!(
        (f["outcome"].as_str(), f["reason"].as_str()),
        (Some("rejected"), Some("token_missing"))
    );
    assert_eq!(f["port"], port, "the refused destination is still recorded");

    // A wrong token is refused at once, for CONNECT and plain HTTP.
    for req in [
        format!(
            "CONNECT 127.0.0.1:{port} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            basic(TOKEN_B)
        ),
        format!(
            "GET http://127.0.0.1:{port}/ HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            basic(TOKEN_B)
        ),
    ] {
        let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
        s.write_all(req.as_bytes()).await.unwrap();
        assert!(read_head(&mut s).await.starts_with("HTTP/1.1 407"));
        let f = h.finished().await;
        assert_eq!(
            (f["reason"].as_str(), f["token"].as_str()),
            (Some("token_invalid"), Some("wrong")),
            "{f}"
        );
    }

    // SOCKS5 with a wrong password fails authentication (RFC 1929).
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(&[0x05, 0x01, 0x02]).await.unwrap();
    let mut sel = [0u8; 2];
    s.read_exact(&mut sel).await.unwrap();
    let mut auth = vec![0x01, 2, b'w', b't', TOKEN_B.len() as u8];
    auth.extend_from_slice(TOKEN_B.as_bytes());
    s.write_all(&auth).await.unwrap();
    let mut status = [0u8; 2];
    s.read_exact(&mut status).await.unwrap();
    assert_eq!(status, [0x01, 0x01]);
    assert_eq!(h.finished().await["reason"], "token_invalid");

    // SOCKS5 without authentication is refused after its destination is read.
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
    s.read_exact(&mut sel).await.unwrap();
    assert_eq!(sel, [0x05, 0x00]);
    let mut req = vec![0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1];
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.unwrap();
    assert_eq!(rep[1], 0x02, "connection not allowed");
    let f = h.finished().await;
    assert_eq!(
        (f["reason"].as_str(), f["port"].as_u64()),
        (Some("token_missing"), Some(port as u64))
    );

    assert_untouched(&target).await;
}

#[tokio::test]
async fn a_request_with_a_body_is_challenged_on_a_connection_that_closes() {
    let (target, port) = untouched().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(
        format!("POST http://127.0.0.1:{port}/ HTTP/1.1\r\nContent-Length: 3\r\n\r\nabc")
            .as_bytes(),
    )
    .await
    .unwrap();
    let head = read_head(&mut s).await;
    assert!(
        head.starts_with("HTTP/1.1 407") && head.contains("Connection: close"),
        "{head}"
    );
    let f = h.finished().await;
    assert_eq!(
        (f["outcome"].as_str(), f["reason"].as_str()),
        (Some("closed"), Some("auth_challenge"))
    );
    assert_untouched(&target).await;
}

#[tokio::test]
async fn plain_http_is_rewritten_for_the_origin() {
    let origin = http_server().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "GET http://127.0.0.1:{origin}/a?b=1 HTTP/1.1\r\nHost: 127.0.0.1:{origin}\r\nProxy-Authorization: {}\r\nProxy-Connection: keep-alive\r\nConnection: X-Secret\r\nX-Secret: 1\r\n\r\n",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut answer = String::new();
    s.read_to_string(&mut answer).await.unwrap();
    assert!(answer.contains("GET /a?b=1 HTTP/1.1"), "{answer}");
    assert!(answer.contains("Connection: close"));
    assert!(!answer.contains("Proxy-Connection"));
    assert!(
        !answer.contains("Proxy-Authorization"),
        "the token stays on this hop"
    );
    assert!(
        !answer.contains("X-Secret"),
        "headers listed in Connection stay on this hop"
    );
    let f = h.finished().await;
    assert_eq!(f["method"], "HTTP");
    assert_eq!(f["token"], "valid");
    assert_eq!(f["outcome"], "ok");
}

#[tokio::test]
async fn https_in_the_clear_is_refused() {
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "GET https://example.com/ HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: {}\r\n\r\n",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 400"));
    let f = h.finished().await;
    assert_eq!(f["outcome"], "rejected");
    assert_eq!(f["reason"], "unsupported_scheme");
}

#[tokio::test]
async fn socks5_with_credentials_tunnels() {
    let echo = echo_server().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(&[0x05, 0x02, 0x00, 0x02]).await.unwrap();
    let mut sel = [0u8; 2];
    s.read_exact(&mut sel).await.unwrap();
    assert_eq!(sel, [0x05, 0x02]);
    let mut auth = vec![0x01, 2, b'w', b't', h.token.len() as u8];
    auth.extend_from_slice(h.token.as_bytes());
    s.write_all(&auth).await.unwrap();
    let mut ok = [0u8; 2];
    s.read_exact(&mut ok).await.unwrap();
    assert_eq!(ok, [0x01, 0x00]);
    let mut req = vec![0x05, 0x01, 0x00, 0x03, 9];
    req.extend_from_slice(b"127.0.0.1");
    req.extend_from_slice(&echo.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.unwrap();
    assert_eq!(rep[1], 0x00);
    s.write_all(b"ping").await.unwrap();
    let mut got = [0u8; 4];
    s.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"ping");
    drop(s);
    let f = h.finished().await;
    assert_eq!(f["method"], "SOCKS5");
    assert_eq!(f["token"], "valid");
}

#[tokio::test]
async fn two_worktrees_reaching_the_same_host_at_once_are_told_apart() {
    let echo = echo_server().await;
    let (tx, mut events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::new(tx);
    let a = open(&core, "wt-a", TOKEN_A, None).await;
    let b = open(&core, "wt-b", TOKEN_B, None).await;
    assert_ne!(a, b);
    let tunnel = |port: u16, token: &'static str, payload: &'static [u8]| async move {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let req = format!(
            "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            basic(token)
        );
        s.write_all(req.as_bytes()).await.unwrap();
        assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
        s.write_all(payload).await.unwrap();
        let mut got = vec![0u8; payload.len()];
        s.read_exact(&mut got).await.unwrap();
        s.shutdown().await.unwrap();
        let _ = s.read_to_end(&mut Vec::new()).await;
    };
    // Both tunnels are open at the same time before either ends.
    tokio::join!(
        tunnel(a, TOKEN_A, b"from-a"),
        tunnel(b, TOKEN_B, b"from-b-longer")
    );
    let mut seen = std::collections::HashMap::new();
    for _ in 0..2 {
        let f = next_finished(&mut events).await;
        seen.insert(
            f["scope"].as_str().unwrap().to_string(),
            f["up"].as_u64().unwrap(),
        );
    }
    assert_eq!(seen["wt-a"], 6);
    assert_eq!(seen["wt-b"], 13);

    // One worktree's token does not open another's listener.
    let mut s = TcpStream::connect(("127.0.0.1", b)).await.unwrap();
    s.write_all(
        format!(
            "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            basic(TOKEN_A)
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 407"));
    let f = next_finished(&mut events).await;
    assert_eq!(
        (f["scope"].as_str(), f["reason"].as_str()),
        (Some("wt-b"), Some("token_invalid"))
    );
}

#[tokio::test]
async fn connections_that_never_show_the_token_cannot_hold_the_core() {
    let echo = echo_server().await;
    let (tx, mut events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::new(tx);
    let a = open(&core, "wt-a", TOKEN_A, None).await;
    let b = open(&core, "wt-b", TOKEN_B, None).await;
    // Someone who found wt-a's port opens connections and sends nothing.
    let mut stalled = Vec::new();
    for _ in 0..MAX_UNAUTHENTICATED {
        stalled.push(TcpStream::connect(("127.0.0.1", a)).await.unwrap());
    }
    // Let the core take them all in before the one past the limit.
    for _ in 0..MAX_UNAUTHENTICATED {
        loop {
            let e = events.recv().await.unwrap();
            if e["event"] == "opened" {
                break;
            }
        }
    }
    let mut over = TcpStream::connect(("127.0.0.1", a)).await.unwrap();
    let read = tokio::time::timeout(Duration::from_secs(2), over.read(&mut [0u8; 1])).await;
    assert!(
        matches!(read, Ok(Ok(0)) | Ok(Err(_))),
        "a connection past the limit is closed at once"
    );
    // Another worktree's listener keeps working.
    let mut s = TcpStream::connect(("127.0.0.1", b)).await.unwrap();
    let req = format!(
        "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
        basic(TOKEN_B)
    );
    s.write_all(req.as_bytes()).await.unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
    // An authenticated connection gives its slot back, so the limit counts only waiting ones.
    drop(stalled.pop());
    loop {
        let f = next_finished(&mut events).await;
        if f["scope"] == "wt-a" {
            break;
        }
    }
    let mut ok = TcpStream::connect(("127.0.0.1", a)).await.unwrap();
    let req = format!(
        "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
        basic(TOKEN_A)
    );
    ok.write_all(req.as_bytes()).await.unwrap();
    assert!(read_head(&mut ok).await.starts_with("HTTP/1.1 200"));
}

#[tokio::test]
async fn chains_through_the_users_upstream_proxy() {
    let echo = echo_server().await;
    // A minimal upstream proxy that records the CONNECT target and tunnels to the echo server.
    let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up.local_addr().unwrap().port();
    let (seen_tx, mut seen) = tokio::sync::mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let (mut s, _) = up.accept().await.unwrap();
        let head = read_head(&mut s).await;
        seen_tx.send(head).unwrap();
        s.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
        let mut e = TcpStream::connect(("127.0.0.1", echo)).await.unwrap();
        let _ = tokio::io::copy_bidirectional(&mut s, &mut e).await;
    });
    // The user's proxy login rides along to the upstream only, separate from the scope token.
    let mut h = harness(Some(format!("http://me:p%40ss@127.0.0.1:{up_port}"))).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "CONNECT example.test:443 HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
    let head = seen.recv().await.unwrap();
    assert!(
        !head.contains(&h.token),
        "the scope token never reaches the user's proxy"
    );
    assert!(
        head.starts_with("CONNECT example.test:443 HTTP/1.1\r\n"),
        "{head}"
    );
    assert!(
        head.contains(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            b64("me:p@ss")
        )),
        "{head}"
    );
    s.write_all(b"abc").await.unwrap();
    let mut got = [0u8; 3];
    s.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"abc");
    s.shutdown().await.unwrap();
    let mut rest = Vec::new();
    let _ = s.read_to_end(&mut rest).await;
    let f = h.finished().await;
    assert_eq!(f["via"], "upstream");
    assert_eq!(
        f["ip"],
        Value::Null,
        "the upstream resolved the name, not the core"
    );
}

#[tokio::test]
async fn plain_http_goes_to_the_upstream_as_a_proxied_request() {
    // An upstream that, like Squid by default, would refuse CONNECT to port 80: it answers
    // with the request head it got, so the test sees what the core sent.
    let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = up.accept().await.unwrap();
        let head = read_head(&mut s).await;
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{head}",
            head.len()
        );
        s.write_all(reply.as_bytes()).await.unwrap();
        s.shutdown().await.unwrap();
    });
    let mut h = harness(Some(format!("http://me:pw@127.0.0.1:{up_port}"))).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "GET http://example.test/a?b=1 HTTP/1.1\r\nHost: example.test\r\nProxy-Authorization: {}\r\n\r\n",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut answer = String::new();
    s.read_to_string(&mut answer).await.unwrap();
    assert!(
        answer.contains("GET http://example.test/a?b=1 HTTP/1.1\r\n"),
        "{answer}"
    );
    assert!(
        answer.contains(&format!("Proxy-Authorization: Basic {}\r\n", b64("me:pw"))),
        "the user's login goes to their proxy, not the scope token: {answer}"
    );
    assert!(!answer.contains(&h.token));
    let f = h.finished().await;
    assert_eq!(f["via"], "upstream", "{f}");
    assert_eq!(f["outcome"], "ok");
}

#[tokio::test]
async fn an_upstream_that_asks_for_ntlm_is_reported_as_unsupported() {
    // A company proxy that offers only NTLM and Negotiate, which the core cannot answer.
    let up = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up_port = up.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = up.accept().await {
            let _ = read_head(&mut s).await;
            let _ = s
                .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: NTLM\r\nProxy-Authenticate: Negotiate\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            let _ = s.shutdown().await;
        }
    });
    let mut h = harness(Some(format!("http://127.0.0.1:{up_port}"))).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(
        format!(
            "CONNECT example.test:443 HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            h.basic()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 502"));
    let f = h.finished().await;
    assert_eq!(
        (f["outcome"].as_str(), f["reason"].as_str()),
        (Some("error"), Some("upstream_auth_unsupported")),
        "{f}"
    );

    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(
        format!(
            "GET http://example.test/ HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            h.basic()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let _ = s.read_to_end(&mut Vec::new()).await;
    let f = h.finished().await;
    assert_eq!(f["reason"], "upstream_auth_unsupported", "{f}");
}

struct Child {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    out: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}

fn spawn_core() -> Child {
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_worktabs-core"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let stdin = child.stdin.take().unwrap();
    let out = BufReader::new(child.stdout.take().unwrap()).lines();
    Child { child, stdin, out }
}

impl Child {
    /// Sends one request and returns its reply, skipping events in between.
    async fn ask(&mut self, line: &str) -> Value {
        self.stdin
            .write_all(format!("{line}\n").as_bytes())
            .await
            .unwrap();
        loop {
            let text = tokio::time::timeout(Duration::from_secs(10), self.out.next_line())
                .await
                .expect("a reply in time")
                .unwrap()
                .unwrap();
            let v: Value = serde_json::from_str(&text).unwrap();
            if v.get("event").is_none() {
                return v;
            }
        }
    }
}

#[tokio::test]
async fn protocol_over_stdio() {
    let mut core = spawn_core();
    let mut replies = Vec::new();
    for line in [
        r#"{"id":1,"op":"hello"}"#,
        r#"{"id":"a","op":"openScope","scope":"wt","token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#,
        r#"{"id":2,"op":"openScope","scope":"wt","token":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#,
        r#"{"id":3,"op":"nope"}"#,
        r#"{"id":4,"op":"closeScope","scope":"wt"}"#,
    ] {
        replies.push(core.ask(line).await);
    }
    assert_eq!(replies[0]["version"], 1);
    assert!(
        replies[0]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c == "rebind")
    );
    assert_eq!(replies[1]["id"], "a");
    assert_eq!(
        replies[2]["port"], replies[1]["port"],
        "opening twice returns the same listener"
    );
    assert_eq!(replies[3]["ok"], false);
    assert_eq!(replies[3]["code"], "bad-request");
    assert_eq!(replies[4]["ok"], true);
    let Child {
        mut child, stdin, ..
    } = core;
    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("the core exits when the app closes stdin")
        .unwrap();
    assert!(status.success());
}

#[tokio::test]
async fn a_restarted_core_rebinds_the_same_port_and_token() {
    let echo = echo_server().await;
    let open = |port: Option<u16>| {
        serde_json::json!({ "id": 1, "op": "openScope", "scope": "wt", "token": TOKEN_A, "port": port }).to_string()
    };
    let tunnel = |port: u16| async move {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let req = format!(
            "CONNECT 127.0.0.1:{echo} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
            basic(TOKEN_A)
        );
        s.write_all(req.as_bytes()).await.unwrap();
        assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
        s.write_all(b"x").await.unwrap();
        let mut got = [0u8; 1];
        s.read_exact(&mut got).await.unwrap();
        s
    };
    let mut first = spawn_core();
    let port = first.ask(&open(None)).await["port"].as_u64().unwrap() as u16;
    // A tunnel that is open when the core dies, as a tab's would be.
    let open_tunnel = tunnel(port).await;
    first.child.kill().await.unwrap();
    drop(open_tunnel);

    let mut second = spawn_core();
    let reply = second.ask(&open(Some(port))).await;
    assert_eq!(reply["port"], port, "{reply}");
    // The tab's proxy URL from before the restart works again.
    drop(tunnel(port).await);

    // A port someone else holds is refused with a code the app can act on.
    let held = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let held_port = held.local_addr().unwrap().port();
    let line = serde_json::json!({ "id": 2, "op": "openScope", "scope": "other", "token": TOKEN_B, "port": held_port });
    assert_eq!(second.ask(&line.to_string()).await["code"], "port-in-use");
}
