//! One client connection: telling HTTP from SOCKS5, checking the scope token, reaching the
//! destination, relaying, and reporting how it ended.
//!
//! The token decides only whether a connection is relayed at all: a connection without the
//! scope's token is never relayed, since it could be any process on this machine claiming a
//! worktree it does not belong to. Rules on destinations come later (#466); this core records.

use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use serde_json::json;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};

use crate::auth::{Token, basic_credential};
use crate::core::{Core, Live, ScopeInfo, Unauthenticated};
use crate::net::{self, Failure};
use crate::relay::{self, End};
use crate::socks;

/// Everything before relaying (sniffing, the request head, the SOCKS handshake) shares one
/// deadline, so a client sending a byte at a time cannot hold the connection open. The retry
/// after a 407 challenge gets a deadline of its own.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HEAD: usize = 32 * 1024;
const TUNNEL_IDLE: Duration = Duration::from_secs(30 * 60);
const HTTP_IDLE: Duration = Duration::from_secs(2 * 60);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

/// Headers that belong to one hop and never go to the destination. The proxy credential must
/// not leak to the origin server either.
const HOP_BY_HOP: &[&str] = &[
    "connection",
    "proxy-connection",
    "keep-alive",
    "proxy-authorization",
    "proxy-authenticate",
    "te",
    "trailer",
    "upgrade",
];

struct Record {
    method: &'static str,
    host: Option<String>,
    port: Option<u16>,
    token: Token,
    /// The core answered 407 on this connection before the client sent its token.
    challenged: bool,
    /// Released once the token is shown (MAX_UNAUTHENTICATED).
    unauthenticated: Unauthenticated,
    ip: Option<IpAddr>,
    via: &'static str,
    outcome: &'static str,
    reason: Option<&'static str>,
}

pub async fn handle(
    core: Arc<Core>,
    scope: ScopeInfo,
    sock: TcpStream,
    peer: SocketAddr,
    unauthenticated: Unauthenticated,
) {
    let started = Instant::now();
    let (id, live) = core.begin();
    core.emit(
        json!({ "event": "opened", "conn": id, "scope": scope.name, "client": peer.to_string() }),
    );
    let mut rec = Record {
        method: "UNKNOWN",
        host: None,
        port: None,
        token: Token::Missing,
        challenged: false,
        unauthenticated,
        ip: None,
        via: if scope.upstream.is_some() {
            "upstream"
        } else {
            "direct"
        },
        outcome: "error",
        reason: None,
    };
    serve(&core, &scope, sock, id, &live, &mut rec).await;
    core.end(id);
    core.emit(json!({
        "event": "finished",
        "conn": id,
        "scope": scope.name,
        "method": rec.method,
        "host": rec.host,
        "port": rec.port,
        "ip": rec.ip.map(|ip| ip.to_string()),
        "via": rec.via,
        "token": rec.token.as_str(),
        "challenged": rec.challenged,
        "outcome": rec.outcome,
        "reason": rec.reason,
        "up": live.up.load(std::sync::atomic::Ordering::Relaxed),
        "down": live.down.load(std::sync::atomic::Ordering::Relaxed),
        "ms": started.elapsed().as_millis() as u64,
    }));
}

async fn serve(
    core: &Core,
    scope: &ScopeInfo,
    sock: TcpStream,
    id: u64,
    live: &Live,
    rec: &mut Record,
) {
    let _ = sock.set_nodelay(true);
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut first = [0u8; 1];
    match timeout(REQUEST_TIMEOUT, sock.peek(&mut first)).await {
        Ok(Ok(1)) => {}
        Ok(_) => return finish(rec, "error", "header_read_error"),
        Err(_) => return finish(rec, "error", "header_timeout"),
    }
    if first[0] == 0x05 {
        return serve_socks(core, scope, sock, id, live, rec, deadline).await;
    }
    serve_http(core, scope, sock, id, live, rec, deadline).await
}

fn finish(rec: &mut Record, outcome: &'static str, reason: &'static str) {
    rec.outcome = outcome;
    rec.reason = Some(reason);
}

fn ended(rec: &mut Record, end: End) {
    let (outcome, reason) = end.outcome();
    rec.outcome = outcome;
    rec.reason = reason;
}

fn dest(core: &Core, id: u64, rec: &Record) {
    core.emit(json!({
        "event": "dest", "conn": id, "method": rec.method,
        "host": rec.host, "port": rec.port, "token": rec.token.as_str(),
    }));
}

/// Reaches the destination, directly or through the user's proxy. Bytes the proxy sent after
/// its reply belong to the client and are returned with the stream.
async fn establish(
    scope: &ScopeInfo,
    host: &str,
    port: u16,
) -> Result<(TcpStream, Option<IpAddr>, Vec<u8>), Failure> {
    if let Some(up) = &scope.upstream {
        let (s, rest) = net::connect_upstream(up, host, port).await?;
        return Ok((s, None, rest));
    }
    let addrs = net::resolve(host, port).await?;
    let (s, ip) = net::connect_any(&addrs, port).await?;
    Ok((s, Some(ip), Vec::new()))
}

async fn serve_socks(
    core: &Core,
    scope: &ScopeInfo,
    mut sock: TcpStream,
    id: u64,
    live: &Live,
    rec: &mut Record,
    deadline: Instant,
) {
    rec.method = "SOCKS5";
    let req =
        match tokio::time::timeout_at(deadline, socks::handshake(&mut sock, &scope.token)).await {
            Ok(Ok(r)) => r,
            Ok(Err(socks::Refused::Rejected(reason))) => {
                if reason == "token_invalid" {
                    rec.token = Token::Wrong;
                }
                return finish(rec, "rejected", reason);
            }
            Ok(Err(socks::Refused::Io(_))) => return finish(rec, "error", "request_parse_error"),
            Err(_) => return finish(rec, "error", "header_timeout"),
        };
    rec.host = Some(req.host.clone());
    rec.port = Some(req.port);
    rec.token = req.token;
    if req.token != Token::Valid {
        let _ = socks::reply(&mut sock, socks::REP_NOT_ALLOWED).await;
        return finish(rec, "rejected", "token_missing");
    }
    rec.unauthenticated = None;
    dest(core, id, rec);
    match establish(scope, &req.host, req.port).await {
        Ok((up, ip, early)) => {
            rec.ip = ip;
            if socks::reply(&mut sock, socks::REP_OK).await.is_err()
                || sock.write_all(&early).await.is_err()
            {
                return finish(rec, "error", "reply_failed");
            }
            live.down
                .fetch_add(early.len() as u64, std::sync::atomic::Ordering::Relaxed);
            ended(
                rec,
                relay::relay(sock, up, TUNNEL_IDLE, WRITE_TIMEOUT, live, false).await,
            );
        }
        Err(f) => {
            let rep = match f {
                Failure::BadTarget(_) => socks::REP_FAILURE,
                _ => socks::REP_HOST_UNREACHABLE,
            };
            let _ = socks::reply(&mut sock, rep).await;
            finish(rec, "error", f.reason());
        }
    }
}

/// Reads up to the end of the request head, starting with bytes already read. Bytes after it (a
/// TLS ClientHello sent right after CONNECT, or the start of a request body) are returned so
/// they can go ahead of the relay.
async fn read_head(
    sock: &mut TcpStream,
    deadline: Instant,
    mut buf: Vec<u8>,
) -> Result<(Vec<u8>, Vec<u8>), &'static str> {
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(pos + 4);
            return Ok((buf, rest));
        }
        if buf.len() > MAX_HEAD {
            return Err("header_too_large");
        }
        match tokio::time::timeout_at(deadline, sock.read(&mut chunk)).await {
            Ok(Ok(0)) | Ok(Err(_)) => return Err("header_read_error"),
            Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
            Err(_) => return Err("header_timeout"),
        }
    }
}

/// A request head, copied out of the read buffer so the connection can read the next one
/// after a challenge.
struct Head {
    method: String,
    target: String,
    headers: Vec<(String, Vec<u8>)>,
}

impl Head {
    fn parse(buf: &[u8]) -> Option<Head> {
        let mut headers = [httparse::EMPTY_HEADER; 64];
        let mut req = httparse::Request::new(&mut headers);
        if !matches!(req.parse(buf), Ok(httparse::Status::Complete(_))) {
            return None;
        }
        Some(Head {
            method: req.method?.to_string(),
            target: req.path?.to_string(),
            headers: req
                .headers
                .iter()
                .map(|h| (h.name.to_string(), h.value.to_vec()))
                .collect(),
        })
    }

    fn values<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a [u8]> + 'a {
        self.headers
            .iter()
            .filter(move |(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_slice())
    }

    fn has(&self, name: &str) -> bool {
        self.values(name).next().is_some()
    }

    /// Lower-case tokens of a comma-separated header such as `Connection`.
    fn tokens(&self, name: &str) -> Vec<String> {
        self.values(name)
            .flat_map(|v| {
                String::from_utf8_lossy(v)
                    .split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    fn credential(&self) -> Option<String> {
        self.values("proxy-authorization")
            .find_map(basic_credential)
    }

    /// A body the core would have to read past to see the next request. Such a request is
    /// challenged on a connection that then closes, and the client sends it again on a new one.
    fn has_body(&self) -> bool {
        self.has("transfer-encoding")
            || self.values("content-length").any(|v| {
                std::str::from_utf8(v)
                    .ok()
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    != Some(0)
            })
    }

    fn wants_close(&self) -> bool {
        let mut listed = self.tokens("connection");
        listed.extend(self.tokens("proxy-connection"));
        listed.iter().any(|t| t == "close")
    }

    /// Where the request goes, for the record. None when the target cannot be read; the request
    /// is then refused further on.
    fn destination(&self) -> Option<(String, u16)> {
        if self.method == "CONNECT" {
            return net::split_host_port(&self.target).ok();
        }
        let url = url::Url::parse(&self.target).ok()?;
        let host = url.host_str()?;
        let host = host.trim_start_matches('[').trim_end_matches(']');
        Some((host.to_string(), url.port_or_known_default()?))
    }
}

async fn respond(sock: &mut TcpStream, status: &str) {
    let text = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let _ = timeout(WRITE_TIMEOUT, sock.write_all(text.as_bytes())).await;
}

/// The Basic challenge that makes clients send the proxy URL's credentials. libcurl (git
/// among its users) sends them only after one. Kept alive when it can be, so the client sends
/// its token on the same connection and the connection is recorded once.
async fn challenge(sock: &mut TcpStream, keep_alive: bool) -> bool {
    let connection = if keep_alive { "keep-alive" } else { "close" };
    let text = format!(
        "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"worktabs\"\r\nContent-Length: 0\r\nConnection: {connection}\r\n\r\n"
    );
    matches!(
        timeout(WRITE_TIMEOUT, sock.write_all(text.as_bytes())).await,
        Ok(Ok(()))
    )
}

async fn serve_http(
    core: &Core,
    scope: &ScopeInfo,
    mut sock: TcpStream,
    id: u64,
    live: &Live,
    rec: &mut Record,
    mut deadline: Instant,
) {
    let mut carry = Vec::new();
    let (req, rest) = loop {
        let (head, rest) = match read_head(&mut sock, deadline, carry).await {
            Ok(v) => v,
            // The client went away after the challenge instead of answering it.
            Err(_) if rec.challenged => return finish(rec, "closed", "auth_challenge"),
            Err(reason) => {
                if reason == "header_too_large" {
                    respond(&mut sock, "400 Bad Request").await;
                }
                return finish(rec, "error", reason);
            }
        };
        let Some(req) = Head::parse(&head) else {
            respond(&mut sock, "400 Bad Request").await;
            return finish(rec, "error", "request_parse_error");
        };
        rec.method = if req.method == "CONNECT" {
            "CONNECT"
        } else {
            "HTTP"
        };
        if let Some((host, port)) = req.destination() {
            rec.host = Some(host);
            rec.port = Some(port);
        }
        rec.token = Token::check(&scope.token, req.credential().as_deref());
        match rec.token {
            Token::Valid => {
                rec.unauthenticated = None;
                break (req, rest);
            }
            Token::Missing if !rec.challenged => {
                rec.challenged = true;
                // Bytes already sent after the head (a body, data sent before the tunnel was
                // up) would have to be read past; such a connection is challenged and closed.
                let keep = rest.is_empty() && !req.has_body() && !req.wants_close();
                if !challenge(&mut sock, keep).await || !keep {
                    return finish(rec, "closed", "auth_challenge");
                }
                carry = rest;
                deadline = Instant::now() + REQUEST_TIMEOUT;
            }
            Token::Missing => {
                challenge(&mut sock, false).await;
                return finish(rec, "rejected", "token_missing");
            }
            Token::Wrong => {
                challenge(&mut sock, false).await;
                return finish(rec, "rejected", "token_invalid");
            }
        }
    };

    if req.method == "CONNECT" {
        let (Some(host), Some(port)) = (rec.host.clone(), rec.port) else {
            respond(&mut sock, "400 Bad Request").await;
            return finish(rec, "error", "bad_target");
        };
        dest(core, id, rec);
        let (mut up, ip, early) = match establish(scope, &host, port).await {
            Ok(v) => v,
            Err(f) => {
                respond(&mut sock, f.http_status()).await;
                return finish(rec, "error", f.reason());
            }
        };
        rec.ip = ip;
        let ok = b"HTTP/1.1 200 Connection Established\r\n\r\n";
        if sock.write_all(ok).await.is_err()
            || sock.write_all(&early).await.is_err()
            || up.write_all(&rest).await.is_err()
        {
            return finish(rec, "error", "reply_failed");
        }
        live.up
            .fetch_add(rest.len() as u64, std::sync::atomic::Ordering::Relaxed);
        live.down
            .fetch_add(early.len() as u64, std::sync::atomic::Ordering::Relaxed);
        return ended(
            rec,
            relay::relay(sock, up, TUNNEL_IDLE, WRITE_TIMEOUT, live, false).await,
        );
    }

    let Ok(url) = url::Url::parse(&req.target) else {
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "error", "request_parse_error");
    };
    if url.scheme() != "http" {
        // HTTPS must come as a CONNECT tunnel; taking https:// in the clear would make the
        // proxy start TLS for a request whose contents were already sent unencrypted.
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "rejected", "unsupported_scheme");
    }
    let (Some(host), Some(port)) = (rec.host.clone(), rec.port) else {
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "error", "request_parse_error");
    };
    dest(core, id, rec);
    if req.has("upgrade") {
        respond(&mut sock, "501 Not Implemented").await;
        return finish(rec, "rejected", "unsupported_feature");
    }
    let listed = req.tokens("connection");
    // Through the user's proxy, plain HTTP goes as an ordinary proxied request in absolute form,
    // not as a CONNECT: many proxies (Squid's default among them) allow CONNECT only to TLS ports.
    let target = match &scope.upstream {
        Some(_) => &url[..url::Position::AfterQuery],
        None => &url[url::Position::BeforePath..url::Position::AfterQuery],
    };
    let mut out = format!("{} {target} HTTP/1.1\r\n", req.method);
    for (name, value) in &req.headers {
        let lower = name.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&lower.as_str()) || listed.contains(&lower) {
            continue;
        }
        out.push_str(name);
        out.push_str(": ");
        out.push_str(&String::from_utf8_lossy(value));
        out.push_str("\r\n");
    }
    if let Some(auth) = scope.upstream.as_ref().and_then(|u| u.auth.as_ref()) {
        out.push_str(&format!("Proxy-Authorization: {auth}\r\n"));
    }
    // One request per connection: the destination closes after its answer, and so do we.
    out.push_str("Connection: close\r\n\r\n");
    let conn = match &scope.upstream {
        Some(proxy) => net::connect_proxy(proxy).await.map(|s| (s, None)),
        None => establish(scope, &host, port)
            .await
            .map(|(s, ip, _)| (s, ip)),
    };
    let (mut up, ip) = match conn {
        Ok(v) => v,
        Err(f) => {
            respond(&mut sock, f.http_status()).await;
            return finish(rec, "error", f.reason());
        }
    };
    rec.ip = ip;
    if up.write_all(out.as_bytes()).await.is_err() || up.write_all(&rest).await.is_err() {
        respond(&mut sock, "502 Bad Gateway").await;
        return finish(rec, "error", "connect_error");
    }
    live.up.fetch_add(
        (out.len() + rest.len()) as u64,
        std::sync::atomic::Ordering::Relaxed,
    );
    let (cr, cw) = sock.into_split();
    let (ur, uw) = up.into_split();
    // The answer passes through as it is; through the user's proxy, its first bytes are kept so
    // a refused proxy login can be told apart in the record (the client still gets the answer:
    // reading it all first would stall an upload the answer waits for).
    let mut sniff = Sniff {
        inner: ur,
        head: Vec::new(),
    };
    let end = relay::relay_halves(
        (cr, cw),
        (&mut sniff, uw),
        HTTP_IDLE,
        WRITE_TIMEOUT,
        live,
        true,
    )
    .await;
    ended(rec, end);
    if scope.upstream.is_some()
        && let Ok(407) = net::reply_status(&sniff.head)
    {
        let f = net::refused(407, &sniff.head);
        finish(rec, "error", f.reason());
    }
}

/// Keeps a copy of the first bytes read through it, up to the end of a reply head.
struct Sniff<R> {
    inner: R,
    head: Vec<u8>,
}

impl<R: AsyncRead + Unpin> AsyncRead for Sniff<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        if self.head.len() < MAX_HEAD && !self.head.windows(4).any(|w| w == b"\r\n\r\n") {
            let new = buf.filled()[before..].to_vec();
            self.head.extend_from_slice(&new);
        }
        poll
    }
}
