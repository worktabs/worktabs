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
        "GET http://127.0.0.1:{origin}/a?b=1 HTTP/1.1\r\nHost: denied.test\r\nProxy-Authorization: {}\r\nProxy-Connection: keep-alive\r\nConnection: X-Secret\r\nX-Secret: 1\r\n\r\n",
        h.basic()
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut answer = String::new();
    s.read_to_string(&mut answer).await.unwrap();
    assert!(answer.contains("GET /a?b=1 HTTP/1.1"), "{answer}");
    assert!(
        answer.contains(&format!("Host: 127.0.0.1:{origin}\r\n"))
            && !answer.contains("denied.test"),
        "the Host is the authority the rules decided: {answer}"
    );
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
    assert_eq!(replies[0]["version"], 5);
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
async fn a_scope_listens_only_on_the_loopback_address_it_names() {
    let mut core = spawn_core();
    let open = |scope: &str, address: &str| {
        serde_json::json!({ "id": 1, "op": "openScope", "scope": scope, "token": TOKEN_A, "address": address }).to_string()
    };
    for address in ["0.0.0.0", "192.168.1.5"] {
        let reply = core.ask(&open("open-proxy", address)).await;
        assert_eq!(reply["code"], "bad-address", "{reply}");
    }
    // macOS has no other loopback address without extra setup.
    if cfg!(target_os = "macos") {
        return;
    }
    let reply = core.ask(&open("wt", "127.0.0.2")).await;
    let port = reply["port"].as_u64().unwrap() as u16;
    TcpStream::connect(("127.0.0.2", port)).await.unwrap();
    assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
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

// ---- Rules in the core (#466) ----------------------------------------------------------------

/// Resolves `*.test` names as a table says, and counts the lookups. Each name can have a list of
/// answers, one per lookup, so a test can change the answer between lookups (DNS rebinding).
struct Table {
    answers: std::sync::Mutex<std::collections::HashMap<String, Vec<Vec<std::net::IpAddr>>>>,
    lookups: std::sync::atomic::AtomicUsize,
}

impl Table {
    fn new(entries: &[(&str, &[&[&str]])]) -> Arc<Table> {
        let answers = entries
            .iter()
            .map(|(name, lists)| {
                let lists = lists
                    .iter()
                    .map(|l| l.iter().map(|a| a.parse().unwrap()).collect())
                    .collect();
                (name.to_string(), lists)
            })
            .collect();
        Arc::new(Table {
            answers: std::sync::Mutex::new(answers),
            lookups: std::sync::atomic::AtomicUsize::new(0),
        })
    }
}

impl worktabs_core::net::Resolve for Table {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        _port: u16,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<Vec<std::net::IpAddr>, worktabs_core::net::Failure>,
                > + Send
                + 'a,
        >,
    > {
        self.lookups
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mut answers = self.answers.lock().unwrap();
        let found = answers.get_mut(host).map(|lists| {
            if lists.len() > 1 {
                lists.remove(0)
            } else {
                lists[0].clone()
            }
        });
        Box::pin(async move {
            found.ok_or_else(|| worktabs_core::net::Failure::Dns("unknown name".into()))
        })
    }
}

async fn rules_core(table: Arc<Table>, rules: Value) -> (Arc<Core>, Receiver<Value>) {
    let (tx, events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::with_resolver(tx, table);
    let line = serde_json::json!({ "id": 0, "op": "setRules", "rules": rules.to_string() });
    let reply = core.handle_line(&line.to_string()).await;
    assert_eq!(reply["ok"], true, "{reply}");
    (core, events)
}

async fn open_scope(core: &Arc<Core>, scope: &str, enforce: bool, upstream: Option<String>) -> u16 {
    let line = serde_json::json!({
        "id": 1, "op": "openScope", "scope": scope, "token": TOKEN_A, "upstream": upstream,
        "enforce": enforce,
        "source": { "kind": "workload", "repository": "repo-1", "worktree": "/repos/app-a" },
    });
    let reply = core.handle_line(&line.to_string()).await;
    assert_eq!(reply["ok"], true, "{reply}");
    reply["port"].as_u64().unwrap() as u16
}

/// Sends a CONNECT with the token and returns the stream and the status line.
async fn connect_to(port: u16, target: &str) -> (TcpStream, String) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let req = format!(
        "CONNECT {target} HTTP/1.1\r\nProxy-Authorization: {}\r\n\r\n",
        basic(TOKEN_A)
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let head = read_head(&mut s).await;
    (s, head)
}

async fn next_event(events: &mut Receiver<Value>, name: &str) -> Value {
    loop {
        let e = tokio::time::timeout(Duration::from_secs(10), events.recv())
            .await
            .expect("an event in time")
            .expect("the channel stays open");
        if e["event"] == name {
            return e;
        }
    }
}

#[tokio::test]
async fn a_denied_destination_is_refused_where_the_core_enforces_and_recorded_elsewhere() {
    let (blocked, port) = untouched().await;
    let table = Table::new(&[("blocked.test", &[&["127.0.0.1"]])]);
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-blocked", "action": "deny", "host": "blocked.test" }] });
    let (core, mut events) = rules_core(Arc::clone(&table), rules).await;
    let enforcing = open_scope(&core, "enforcing", true, None).await;
    let recording = open_scope(&core, "recording", false, None).await;

    let (_s, head) = connect_to(enforcing, &format!("blocked.test:{port}")).await;
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    assert_untouched(&blocked).await;
    let f = next_finished(&mut events).await;
    assert_eq!(
        (f["outcome"].as_str(), f["reason"].as_str()),
        (Some("rejected"), Some("policy_denied")),
        "{f}"
    );
    assert_eq!(f["decision"]["action"], "deny");
    assert_eq!(f["decision"]["rule"], "no-blocked");
    assert_eq!(f["enforced"], true);

    // SOCKS5 is refused the same way.
    let mut s = TcpStream::connect(("127.0.0.1", enforcing)).await.unwrap();
    s.write_all(&[5, 1, 2]).await.unwrap();
    let mut reply = [0u8; 2];
    s.read_exact(&mut reply).await.unwrap();
    let mut auth = vec![1, 2, b'w', b't', TOKEN_A.len() as u8];
    auth.extend_from_slice(TOKEN_A.as_bytes());
    s.write_all(&auth).await.unwrap();
    s.read_exact(&mut reply).await.unwrap();
    let mut req = vec![5, 1, 0, 3, b"blocked.test".len() as u8];
    req.extend_from_slice(b"blocked.test");
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut answer = [0u8; 2];
    s.read_exact(&mut answer).await.unwrap();
    assert_eq!(answer[1], 0x02, "not allowed by the ruleset");
    assert_untouched(&blocked).await;
    assert_eq!(next_finished(&mut events).await["reason"], "policy_denied");
    // The name is denied whatever it resolves to, so it was never looked up.
    assert_eq!(table.lookups.load(std::sync::atomic::Ordering::SeqCst), 0);

    // Where the core only records, the connection goes ahead and says what the rules would do.
    let (_s, head) = connect_to(recording, &format!("blocked.test:{port}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert!(
        tokio::time::timeout(Duration::from_secs(5), blocked.accept())
            .await
            .is_ok()
    );
    drop(_s);
    let f = next_finished(&mut events).await;
    assert_eq!(f["enforced"], false);
    assert_eq!(f["decision"]["action"], "allow");
    assert_eq!(f["decision"]["reason"], "monitor");
    assert_eq!(f["decision"]["matched"]["action"], "deny");
    assert_eq!(f["decision"]["matched"]["rule"], "no-blocked");
}

#[tokio::test]
async fn a_name_is_resolved_once_and_only_the_addresses_judged_allowed_are_connected() {
    let echo = echo_server().await;
    // The first lookup gives a denied and an allowed address; a second lookup would give only the
    // denied one. The core must connect to the allowed address of the one lookup it judged.
    let table = Table::new(&[("mixed.test", &[&["::1", "127.0.0.1"], &["::1"]])]);
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-v6-loopback", "action": "deny", "cidr": "::1/128" }] });
    let (core, mut events) = rules_core(Arc::clone(&table), rules).await;
    let port = open_scope(&core, "wt", true, None).await;
    let (mut s, head) = connect_to(port, &format!("mixed.test:{echo}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    s.write_all(b"hi").await.unwrap();
    let mut got = [0u8; 2];
    s.read_exact(&mut got).await.unwrap();
    drop(s);
    let f = next_finished(&mut events).await;
    assert_eq!(f["ip"], "127.0.0.1", "{f}");
    assert_eq!(f["decision"]["addresses"], serde_json::json!(["127.0.0.1"]));
    assert_eq!(table.lookups.load(std::sync::atomic::Ordering::SeqCst), 1);

    // The next connection gets the second answer, which is denied, and goes nowhere.
    let (_s, head) = connect_to(port, &format!("mixed.test:{echo}")).await;
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    assert_eq!(
        next_finished(&mut events).await["decision"]["rule"],
        "no-v6-loopback"
    );
}

/// A user's proxy that tunnels every CONNECT to `echo` and reports each target it was asked for.
async fn upstream_to(echo: u16) -> (u16, tokio::sync::mpsc::UnboundedReceiver<String>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let (tx, seen) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            let tx = tx.clone();
            tokio::spawn(async move {
                let head = read_head(&mut s).await;
                let _ = tx.send(head.lines().next().unwrap_or("").to_string());
                s.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
                let mut e = TcpStream::connect(("127.0.0.1", echo)).await.unwrap();
                let _ = tokio::io::copy_bidirectional(&mut s, &mut e).await;
            });
        }
    });
    (port, seen)
}

#[tokio::test]
async fn strict_holds_the_connection_until_the_app_answers() {
    let echo = echo_server().await;
    let (up, mut seen) = upstream_to(echo).await;
    let rules = serde_json::json!({ "version": 1, "mode": "strict" });
    let (core, mut events) = rules_core(Table::new(&[]), rules).await;
    // Through the user's proxy the core sees the target but not its addresses, so a new name is
    // a question for the user rather than an internal address.
    let port = open_scope(&core, "wt", true, Some(format!("http://127.0.0.1:{up}"))).await;
    let answer = |pending: &Value, answer: &str| {
        serde_json::json!({ "id": 9, "op": "answer", "pending": pending["id"], "answer": answer })
            .to_string()
    };

    // Allowed once: the held connection goes through, using the approval.
    let held = tokio::spawn(async move { connect_to(port, "new.test:443").await });
    let pending = next_event(&mut events, "pending").await;
    assert_eq!(
        (
            pending["protocol"].as_str(),
            pending["host"].as_str(),
            pending["port"].as_u64()
        ),
        (Some("https"), Some("new.test"), Some(443))
    );
    assert_eq!(pending["scope"], "wt");
    assert_eq!(
        core.handle_line(&answer(&pending, "allowOnce")).await["ok"],
        true
    );
    let (mut s, head) = held.await.unwrap();
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert_eq!(seen.recv().await.unwrap(), "CONNECT new.test:443 HTTP/1.1");
    s.write_all(b"ok").await.unwrap();
    let mut got = [0u8; 2];
    s.read_exact(&mut got).await.unwrap();
    drop(s);
    let f = next_finished(&mut events).await;
    assert_eq!(f["decision"]["reason"], "approval", "{f}");
    assert_eq!(f["decision"]["via"], "upstream-proxy");
    assert!(f["decision"]["approval"].is_string());

    // The approval was for that connection only: the next one asks again. Denied, it goes nowhere.
    let held = tokio::spawn(async move { connect_to(port, "new.test:443").await });
    let pending = next_event(&mut events, "pending").await;
    core.handle_line(&answer(&pending, "deny")).await;
    let (_s, head) = held.await.unwrap();
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    assert_eq!(
        next_finished(&mut events).await["reason"],
        "approval_denied"
    );

    // Unanswered, the question expires and the connection is refused; a late answer is refused.
    core.set_approval_wait(Duration::from_millis(200));
    let (_s, head) = connect_to(port, "new.test:443").await;
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    let ended = next_event(&mut events, "pendingEnded").await;
    assert_eq!(ended["result"], "expired");
    assert_eq!(
        next_finished(&mut events).await["reason"],
        "approval_expired"
    );
    let late = core.handle_line(&answer(&ended, "allowOnce")).await;
    assert_eq!(late["code"], "unknown-pending");

    // Closing the scope ends its questions.
    core.set_approval_wait(Duration::from_secs(30));
    let held = tokio::spawn(async move { connect_to(port, "new.test:443").await });
    next_event(&mut events, "pending").await;
    core.handle_line(r#"{"id":5,"op":"closeScope","scope":"wt"}"#)
        .await;
    let (_s, head) = held.await.unwrap();
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    assert_eq!(next_finished(&mut events).await["reason"], "scope_closed");
    assert!(
        seen.try_recv().is_err(),
        "nothing but the approved connection reached the proxy"
    );
}

#[tokio::test]
async fn through_the_users_proxy_the_target_is_decided_before_the_proxy_hears_of_it() {
    let echo = echo_server().await;
    let (up, mut seen) = upstream_to(echo).await;
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-paste", "action": "deny", "host": "paste.test" }] });
    let (core, mut events) = rules_core(Table::new(&[]), rules).await;
    let port = open_scope(&core, "wt", true, Some(format!("http://127.0.0.1:{up}"))).await;
    let (_s, head) = connect_to(port, "paste.test:443").await;
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    let f = next_finished(&mut events).await;
    assert_eq!(f["decision"]["rule"], "no-paste", "{f}");
    assert_eq!(f["decision"]["via"], "upstream-proxy");
    let (_s, head) = connect_to(port, "ok.test:443").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    assert_eq!(seen.recv().await.unwrap(), "CONNECT ok.test:443 HTTP/1.1");
    assert!(
        seen.try_recv().is_err(),
        "the denied target never reached the proxy"
    );
}

#[tokio::test]
async fn changed_rules_close_the_open_connections_they_now_deny() {
    let echo = echo_server().await;
    let table = Table::new(&[("echo.test", &[&["127.0.0.1"]])]);
    let (core, mut events) = rules_core(
        table,
        serde_json::json!({ "version": 1, "mode": "standard" }),
    )
    .await;
    let enforcing = open_scope(&core, "enforcing", true, None).await;
    let recording = open_scope(&core, "recording", false, None).await;
    let (mut closed, head) = connect_to(enforcing, &format!("echo.test:{echo}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let (mut kept, head) = connect_to(recording, &format!("echo.test:{echo}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");

    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-echo", "action": "deny", "host": "echo.test" }] });
    let line = serde_json::json!({ "id": 2, "op": "setRules", "rules": rules.to_string() });
    assert_eq!(core.handle_line(&line.to_string()).await["ok"], true);
    let f = next_finished(&mut events).await;
    assert_eq!(
        (f["scope"].as_str(), f["reason"].as_str()),
        (Some("enforcing"), Some("policy_changed")),
        "{f}"
    );
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), closed.read_to_end(&mut rest)).await;

    // A scope that only records blocks nothing, also afterwards.
    kept.write_all(b"still").await.unwrap();
    let mut got = [0u8; 5];
    kept.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"still");
}

#[tokio::test]
async fn only_a_connection_the_user_allowed_stays_open_when_no_rule_allows_it_any_more() {
    let echo = echo_server().await;
    let (up, _seen) = upstream_to(echo).await;
    let rules = serde_json::json!({ "version": 1, "mode": "strict",
        "rules": [{ "id": "ruled", "action": "allow", "host": "ruled.test" }] });
    let (core, mut events) = rules_core(Table::new(&[]), rules).await;
    let port = open_scope(&core, "wt", true, Some(format!("http://127.0.0.1:{up}"))).await;

    let (mut ruled, head) = connect_to(port, "ruled.test:443").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    let held = tokio::spawn(async move { connect_to(port, "asked.test:443").await });
    let pending = next_event(&mut events, "pending").await;
    assert_eq!(pending["host"], "asked.test");
    let line = serde_json::json!({ "id": 2, "op": "answer", "pending": pending["id"], "answer": "allowOnce" });
    assert_eq!(core.handle_line(&line.to_string()).await["ok"], true);
    let (mut asked, head) = held.await.unwrap();
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");

    // Strict would ask about both now. The user allowed only one of them.
    let rules = serde_json::json!({ "version": 1, "mode": "strict" });
    let line = serde_json::json!({ "id": 3, "op": "setRules", "rules": rules.to_string() });
    assert_eq!(core.handle_line(&line.to_string()).await["ok"], true);
    let closed = tokio::time::timeout(Duration::from_secs(5), next_finished(&mut events))
        .await
        .expect("the connection that a rule allowed closes");
    assert_eq!(
        (closed["host"].as_str(), closed["reason"].as_str()),
        (Some("ruled.test"), Some("policy_changed")),
        "{closed}"
    );
    let mut got = [0u8; 2];
    assert_eq!(ruled.read(&mut got).await.unwrap_or(0), 0);
    asked.write_all(b"ok").await.unwrap();
    asked.read_exact(&mut got).await.unwrap();
    assert_eq!(&got, b"ok");
}

#[tokio::test]
async fn rules_the_core_cannot_read_apply_no_policy_and_queries_decide_without_connecting() {
    let (core, _events) = rules_core(
        Table::new(&[]),
        serde_json::json!({ "version": 1, "mode": "strict" }),
    )
    .await;
    let bad = core
        .handle_line(r#"{"id":1,"op":"setRules","rules":"{\"version\":2}"}"#)
        .await;
    assert_eq!(bad["code"], "bad-rules", "{bad}");
    let query = |request: Value| {
        serde_json::json!({ "id": 2, "op": "query", "kind": "connection", "request": request })
            .to_string()
    };
    let request = serde_json::json!({
        "source": { "kind": "workload", "worktree": "/w", "launch": "l" },
        "destination": { "protocol": "https", "host": "example.com", "port": 443 },
        "addresses": ["93.184.216.34"],
    });
    let reply = core.handle_line(&query(request.clone())).await;
    assert_eq!(reply["decision"]["reason"], "policy-unavailable", "{reply}");

    let line = serde_json::json!({ "id": 3, "op": "setRules", "rules": serde_json::json!({ "version": 1, "mode": "strict" }).to_string() });
    core.handle_line(&line.to_string()).await;
    let reply = core.handle_line(&query(request)).await;
    assert_eq!(reply["decision"]["action"], "prompt", "{reply}");
    let handoff = core
        .handle_line(r#"{"id":4,"op":"query","kind":"handoff","source":{"kind":"unknown"}}"#)
        .await;
    assert_eq!(handoff["decision"]["reason"], "unknown-source", "{handoff}");
}

#[tokio::test]
async fn a_recording_scope_records_the_decision_for_the_address_it_reached() {
    let echo = echo_server().await;
    // IPv4 goes first, so the core reaches 127.0.0.1, which the rules deny, although the name
    // also has an address they allow.
    let table = Table::new(&[("mixed.test", &[&["::1", "127.0.0.1"]])]);
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-v4-loopback", "action": "deny", "cidr": "127.0.0.0/8" }] });
    let (core, mut events) = rules_core(table, rules).await;
    let port = open_scope(&core, "wt", false, None).await;
    let (s, head) = connect_to(port, &format!("mixed.test:{echo}")).await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");
    drop(s);
    let f = next_finished(&mut events).await;
    assert_eq!(f["ip"], "127.0.0.1", "{f}");
    assert_eq!(f["decision"]["matched"]["action"], "deny", "{f}");
    assert_eq!(f["decision"]["matched"]["rule"], "no-v4-loopback");
}

#[tokio::test]
async fn rules_that_change_while_a_connection_is_set_up_still_apply_to_it() {
    let echo = echo_server().await;
    // A user's proxy that answers the CONNECT only when the test says so.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up = l.local_addr().unwrap().port();
    let (go_tx, go) = tokio::sync::oneshot::channel::<()>();
    let (asked_tx, asked) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        read_head(&mut s).await;
        asked_tx.send(()).unwrap();
        go.await.unwrap();
        s.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await.unwrap();
        let mut e = TcpStream::connect(("127.0.0.1", echo)).await.unwrap();
        let _ = tokio::io::copy_bidirectional(&mut s, &mut e).await;
    });
    let (core, mut events) = rules_core(
        Table::new(&[]),
        serde_json::json!({ "version": 1, "mode": "standard" }),
    )
    .await;
    let port = open_scope(&core, "wt", true, Some(format!("http://127.0.0.1:{up}"))).await;
    let held = tokio::spawn(async move { connect_to(port, "late.test:443").await });
    asked.await.unwrap();
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-late", "action": "deny", "host": "late.test" }] });
    let line = serde_json::json!({ "id": 2, "op": "setRules", "rules": rules.to_string() });
    core.handle_line(&line.to_string()).await;
    go_tx.send(()).unwrap();
    let (_s, head) = held.await.unwrap();
    assert!(head.starts_with("HTTP/1.1 403"), "{head}");
    let f = next_finished(&mut events).await;
    assert_eq!(
        (f["outcome"].as_str(), f["reason"].as_str()),
        (Some("rejected"), Some("policy_denied")),
        "{f}"
    );
    assert_eq!(f["decision"]["rule"], "no-late");
}

#[tokio::test]
async fn a_tunnel_through_the_users_proxy_is_watched_at_the_proxy_address_it_reached() {
    let echo = echo_server().await;
    let (up, _seen) = upstream_to(echo).await;
    // The proxy's name has two addresses; IPv4 goes first, so the core reaches 127.0.0.1.
    let table = Table::new(&[("proxy.test", &[&["::1", "127.0.0.1"]])]);
    let (core, mut events) = rules_core(
        table,
        serde_json::json!({ "version": 1, "mode": "standard" }),
    )
    .await;
    let port = open_scope(&core, "wt", true, Some(format!("http://proxy.test:{up}"))).await;
    let (mut s, head) = connect_to(port, "ok.test:443").await;
    assert!(head.starts_with("HTTP/1.1 200"), "{head}");

    // Denying the address it reached closes it, although the other address stays allowed.
    let rules = serde_json::json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "no-v4-loopback", "action": "deny", "cidr": "127.0.0.0/8" }] });
    let line = serde_json::json!({ "id": 2, "op": "setRules", "rules": rules.to_string() });
    assert_eq!(core.handle_line(&line.to_string()).await["ok"], true);
    // Bounded as a whole: `stats` keeps coming while the tunnel stays open.
    let f = tokio::time::timeout(Duration::from_secs(10), next_finished(&mut events))
        .await
        .expect("the tunnel closes");
    assert_eq!(f["reason"], "policy_changed", "{f}");
    assert_eq!(f["ip"], Value::Null, "the proxy resolved the target");
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut rest)).await;
}

/// Reads events until one with this name.
#[cfg(any(windows, target_os = "macos"))]
async fn bypass_event(events: &mut Receiver<Value>, name: &str) -> Value {
    loop {
        let e = tokio::time::timeout(Duration::from_secs(20), events.recv())
            .await
            .expect("an event in time")
            .expect("the channel stays open");
        assert_ne!(e["event"], "bypassWatch", "{e}");
        if e["event"] == name {
            return e;
        }
    }
}

/// The real processes and sockets of the machine: a program started by a program the tab started,
/// holding a socket of its own. It is a UDP socket, which stays open for as long as the program
/// says, whatever the network of the machine does with an attempt to connect.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test]
async fn a_connection_around_the_core_is_reported_with_its_scope_and_process() {
    const PROBE: &str = "WORKTABS_CORE_TEST_PROBE";
    const THIS: &str = "a_connection_around_the_core_is_reported_with_its_scope_and_process";
    // This test runs itself as the programs: a "code-server" that starts a "tool".
    let again = |role: &str| {
        let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
        command.args([THIS, "--exact"]).env(PROBE, role);
        command.stdout(std::process::Stdio::null());
        command.kill_on_drop(true);
        command
    };
    match std::env::var(PROBE).as_deref() {
        Ok("server") => {
            let _ = again("tool").status().await;
            return;
        }
        Ok(_) => {
            let _local = TcpStream::connect(("127.0.0.1", echo_server().await)).await;
            let _around = tokio::net::UdpSocket::bind("0.0.0.0:0").await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
            return;
        }
        Err(_) => {}
    }
    let (tx, mut events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::new(tx);
    open(&core, "wt-a", TOKEN_A, None).await;
    open(&core, "wt-b", TOKEN_B, None).await;
    let server = || {
        let mut command = again("server");
        // As Worktabs starts code-server. In the group of this test, whatever else runs in it,
        // such as the CI runner, would count as the tab's.
        #[cfg(unix)]
        command.process_group(0);
        command.spawn().unwrap()
    };
    let (mut server, mut other) = (server(), server());
    for (scope, child) in [("wt-a", &server), ("wt-b", &other)] {
        let line = serde_json::json!({ "id": 2, "op": "watch", "scope": scope, "pid": child.id() });
        assert_eq!(core.handle_line(&line.to_string()).await["ok"], true);
    }
    // The same program in two tabs, told apart.
    let first = bypass_event(&mut events, "bypassOpened").await;
    let second = bypass_event(&mut events, "bypassOpened").await;
    let mut scopes = [first["scope"].clone(), second["scope"].clone()];
    scopes.sort_by_key(|s| s.to_string());
    assert_eq!(scopes, ["wt-a", "wt-b"], "{first} {second}");
    assert_eq!(
        (&first["host"], &first["protocol"]),
        (&Value::Null, &"udp".into())
    );
    let program = std::env::current_exe().unwrap();
    let program = program.file_name().unwrap().to_string_lossy().into_owned();
    let process = first["process"].as_str().unwrap();
    // macOS keeps the first 31 bytes of a name.
    assert!(
        !process.is_empty() && program.starts_with(process),
        "{process}"
    );
    // Its command line, without the folder, and the "code-server" above it is not named.
    let command = first["command"].as_str().unwrap();
    assert!(
        command.starts_with(process) && command.ends_with("--exact"),
        "{first}"
    );
    assert_eq!(first["parents"], serde_json::json!([]));
    let ended = bypass_event(&mut events, "bypassEnded").await;
    assert_eq!(ended["command"].as_str(), Some(command));
    assert!(ended["ms"].as_u64().unwrap() >= 1000, "{ended}");
    let _ = tokio::join!(server.wait(), other.wait());
}

#[tokio::test]
async fn only_an_open_scope_can_be_watched() {
    let (tx, _events) = tokio::sync::mpsc::channel(OUT_QUEUE);
    let core = Core::new(tx);
    let reply = core
        .handle_line(r#"{"id":1,"op":"watch","scope":"none","pid":1}"#)
        .await;
    let code = if cfg!(any(windows, target_os = "macos")) {
        "unknown-scope"
    } else {
        "unsupported"
    };
    assert_eq!(reply["code"], code);
}
