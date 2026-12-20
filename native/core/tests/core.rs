//! End-to-end tests against local servers: the core in-process for the proxy paths, and the
//! built binary for the line protocol.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::UnboundedReceiver;

use worktabs_core::core::Core;

struct Harness {
    core: Arc<Core>,
    events: UnboundedReceiver<Value>,
    port: u16,
    token: String,
}

async fn harness(upstream: Option<String>) -> Harness {
    let (tx, events) = tokio::sync::mpsc::unbounded_channel();
    let core = Core::new(tx);
    let line =
        serde_json::json!({ "id": 1, "op": "openScope", "scope": "wt-a", "upstream": upstream });
    let reply = core.handle_line(&line.to_string()).await;
    assert_eq!(reply["ok"], true, "{reply}");
    Harness {
        port: reply["port"].as_u64().unwrap() as u16,
        token: reply["token"].as_str().unwrap().to_string(),
        core,
        events,
    }
}

impl Harness {
    async fn finished(&mut self) -> Value {
        loop {
            let e = tokio::time::timeout(Duration::from_secs(10), self.events.recv())
                .await
                .expect("an event in time")
                .expect("the channel stays open");
            if e["event"] == "finished" {
                return e;
            }
        }
    }

    fn basic(&self) -> String {
        format!("Basic {}", b64(&format!("wt:{}", self.token)))
    }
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
    assert_eq!(f["up"], 5);
    assert_eq!(f["down"], 5);
    assert_eq!(f["ip"], "127.0.0.1");
}

#[tokio::test]
async fn plain_http_is_rewritten_for_the_origin() {
    let origin = http_server().await;
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    let req = format!(
        "GET http://127.0.0.1:{origin}/a?b=1 HTTP/1.1\r\nHost: 127.0.0.1:{origin}\r\nProxy-Connection: keep-alive\r\nConnection: X-Secret\r\nX-Secret: 1\r\n\r\n"
    );
    s.write_all(req.as_bytes()).await.unwrap();
    let mut answer = String::new();
    s.read_to_string(&mut answer).await.unwrap();
    assert!(answer.contains("GET /a?b=1 HTTP/1.1"), "{answer}");
    assert!(answer.contains("Connection: close"));
    assert!(!answer.contains("Proxy-Connection"));
    assert!(
        !answer.contains("X-Secret"),
        "headers listed in Connection stay on this hop"
    );
    let f = h.finished().await;
    assert_eq!(f["method"], "HTTP");
    assert_eq!(f["token"], "missing");
}

#[tokio::test]
async fn https_in_the_clear_is_refused() {
    let mut h = harness(None).await;
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(b"GET https://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
        .await
        .unwrap();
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
async fn denied_hosts_get_no_connection() {
    let mut h = harness(None).await;
    h.core
        .handle_line(r#"{"id":2,"op":"setRules","deny":["localhost"]}"#)
        .await;
    // The listener would accept if the proxy connected; it must never see a connection.
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = target.local_addr().unwrap().port();
    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(format!("CONNECT localhost:{port} HTTP/1.1\r\n\r\n").as_bytes())
        .await
        .unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 403"));
    let f = h.finished().await;
    assert_eq!(f["outcome"], "rejected");
    assert_eq!(f["reason"], "rule_denied");

    let mut s = TcpStream::connect(("127.0.0.1", h.port)).await.unwrap();
    s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
    let mut sel = [0u8; 2];
    s.read_exact(&mut sel).await.unwrap();
    let mut req = vec![0x05, 0x01, 0x00, 0x03, 9];
    req.extend_from_slice(b"localhost");
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut rep = [0u8; 10];
    s.read_exact(&mut rep).await.unwrap();
    assert_eq!(rep[1], 0x02, "connection not allowed by ruleset");
    assert_eq!(h.finished().await["reason"], "rule_denied");
    assert!(
        tokio::time::timeout(Duration::from_millis(200), target.accept())
            .await
            .is_err()
    );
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
    s.write_all(b"CONNECT example.test:443 HTTP/1.1\r\n\r\n")
        .await
        .unwrap();
    assert!(read_head(&mut s).await.starts_with("HTTP/1.1 200"));
    let head = seen.recv().await.unwrap();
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
async fn protocol_over_stdio() {
    use tokio::process::Command;
    let mut child = Command::new(env!("CARGO_BIN_EXE_worktabs-core"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut replies = Vec::new();
    for line in [
        r#"{"id":1,"op":"hello"}"#,
        r#"{"id":"a","op":"openScope","scope":"wt"}"#,
        r#"{"id":2,"op":"openScope","scope":"wt"}"#,
        r#"{"id":3,"op":"nope"}"#,
        r#"{"id":4,"op":"closeScope","scope":"wt"}"#,
    ] {
        stdin
            .write_all(format!("{line}\n").as_bytes())
            .await
            .unwrap();
        let text = out.next_line().await.unwrap().unwrap();
        replies.push(serde_json::from_str::<Value>(&text).unwrap());
    }
    assert_eq!(replies[0]["version"], 1);
    assert!(
        replies[0]["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c == "socks5")
    );
    assert_eq!(replies[1]["id"], "a");
    assert_eq!(
        replies[2]["port"], replies[1]["port"],
        "opening twice returns the same listener"
    );
    assert_eq!(replies[3]["ok"], false);
    assert_eq!(replies[4]["ok"], true);
    drop(stdin);
    let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .expect("the core exits when the app closes stdin")
        .unwrap();
    assert!(status.success());
}
