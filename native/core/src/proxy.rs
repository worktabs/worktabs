//! One client connection: telling HTTP from SOCKS5, checking the rules, reaching the
//! destination, relaying, and reporting how it ended.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};

use crate::core::{Core, Live, ScopeInfo};
use crate::net::{self, Failure};
use crate::relay::{self, End};
use crate::socks;

/// Everything before relaying (sniffing, the request head, the SOCKS handshake) shares one
/// deadline, so a client sending a byte at a time cannot hold the connection open.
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

#[derive(Default)]
struct Record {
    method: &'static str,
    host: Option<String>,
    port: Option<u16>,
    token: &'static str,
    ip: Option<IpAddr>,
    via: &'static str,
    outcome: &'static str,
    reason: Option<&'static str>,
}

pub async fn handle(core: Arc<Core>, scope: ScopeInfo, sock: TcpStream, peer: SocketAddr) {
    let started = Instant::now();
    let (id, live) = core.begin();
    core.emit(
        json!({ "event": "opened", "conn": id, "scope": scope.name, "client": peer.to_string() }),
    );
    let mut rec = Record {
        method: "UNKNOWN",
        token: "missing",
        via: if scope.upstream.is_some() {
            "upstream"
        } else {
            "direct"
        },
        ..Default::default()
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
        "token": rec.token,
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
        "host": rec.host, "port": rec.port, "token": rec.token,
    }));
}

fn token_state(scope: &ScopeInfo, credential: Option<&str>) -> &'static str {
    match credential {
        None => "missing",
        Some(c) if c == scope.token => "valid",
        Some(_) => "wrong",
    }
}

async fn establish(
    scope: &ScopeInfo,
    host: &str,
    port: u16,
) -> Result<(TcpStream, Option<IpAddr>), Failure> {
    if let Some(up) = &scope.upstream {
        return Ok((net::connect_upstream(up, host, port).await?, None));
    }
    let addrs = net::resolve(host, port).await?;
    let (s, ip) = net::connect_any(&addrs, port).await?;
    Ok((s, Some(ip)))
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
    let req = match tokio::time::timeout_at(deadline, socks::handshake(&mut sock)).await {
        Ok(Ok(r)) => r,
        Ok(Err(socks::Refused::Rejected(reason))) => return finish(rec, "rejected", reason),
        Ok(Err(socks::Refused::Io(_))) => return finish(rec, "error", "request_parse_error"),
        Err(_) => return finish(rec, "error", "header_timeout"),
    };
    rec.host = Some(req.host.clone());
    rec.port = Some(req.port);
    rec.token = token_state(scope, req.credential.as_deref());
    dest(core, id, rec);
    if core.denied(&req.host) {
        let _ = socks::reply(&mut sock, socks::REP_NOT_ALLOWED).await;
        return finish(rec, "rejected", "rule_denied");
    }
    match establish(scope, &req.host, req.port).await {
        Ok((up, ip)) => {
            rec.ip = ip;
            if socks::reply(&mut sock, socks::REP_OK).await.is_err() {
                return finish(rec, "error", "reply_failed");
            }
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

/// Reads up to the end of the request head. Bytes after it (a TLS ClientHello sent right after
/// CONNECT, or the start of a request body) are returned so they can go ahead of the relay.
async fn read_head(
    sock: &mut TcpStream,
    deadline: Instant,
) -> Result<(Vec<u8>, Vec<u8>), &'static str> {
    let mut buf = Vec::with_capacity(4096);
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

async fn respond(sock: &mut TcpStream, status: &str) {
    let text = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let _ = timeout(WRITE_TIMEOUT, sock.write_all(text.as_bytes())).await;
}

async fn serve_http(
    core: &Core,
    scope: &ScopeInfo,
    mut sock: TcpStream,
    id: u64,
    live: &Live,
    rec: &mut Record,
    deadline: Instant,
) {
    let (head, rest) = match read_head(&mut sock, deadline).await {
        Ok(v) => v,
        Err(reason) => {
            if reason == "header_too_large" {
                respond(&mut sock, "400 Bad Request").await;
            }
            return finish(rec, "error", reason);
        }
    };
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut req = httparse::Request::new(&mut headers);
    if !matches!(req.parse(&head), Ok(httparse::Status::Complete(_))) {
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "error", "request_parse_error");
    }
    let method = req.method.unwrap_or("").to_string();
    let target = req.path.unwrap_or("").to_string();
    let credential = req
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("proxy-authorization"))
        .and_then(|h| basic_credential(h.value));
    rec.token = token_state(scope, credential.as_deref());

    if method == "CONNECT" {
        rec.method = "CONNECT";
        let (host, port) = match net::split_host_port(&target) {
            Ok(v) => v,
            Err(f) => {
                respond(&mut sock, f.http_status()).await;
                return finish(rec, "error", f.reason());
            }
        };
        rec.host = Some(host.clone());
        rec.port = Some(port);
        dest(core, id, rec);
        if core.denied(&host) {
            respond(&mut sock, "403 Forbidden").await;
            return finish(rec, "rejected", "rule_denied");
        }
        let (mut up, ip) = match establish(scope, &host, port).await {
            Ok(v) => v,
            Err(f) => {
                respond(&mut sock, f.http_status()).await;
                return finish(rec, "error", f.reason());
            }
        };
        rec.ip = ip;
        let ok = b"HTTP/1.1 200 Connection Established\r\n\r\n";
        if sock.write_all(ok).await.is_err() || up.write_all(&rest).await.is_err() {
            return finish(rec, "error", "reply_failed");
        }
        live.up
            .fetch_add(rest.len() as u64, std::sync::atomic::Ordering::Relaxed);
        return ended(
            rec,
            relay::relay(sock, up, TUNNEL_IDLE, WRITE_TIMEOUT, live, false).await,
        );
    }

    rec.method = "HTTP";
    let Ok(url) = url::Url::parse(&target) else {
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "error", "request_parse_error");
    };
    if url.scheme() != "http" {
        // HTTPS must come as a CONNECT tunnel; taking https:// in the clear would make the
        // proxy start TLS for a request whose contents were already sent unencrypted.
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "rejected", "unsupported_scheme");
    }
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        respond(&mut sock, "400 Bad Request").await;
        return finish(rec, "error", "request_parse_error");
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    rec.host = Some(host.clone());
    rec.port = Some(port);
    dest(core, id, rec);
    if req
        .headers
        .iter()
        .any(|h| h.name.eq_ignore_ascii_case("upgrade"))
    {
        respond(&mut sock, "501 Not Implemented").await;
        return finish(rec, "rejected", "unsupported_feature");
    }
    if core.denied(&host) {
        respond(&mut sock, "403 Forbidden").await;
        return finish(rec, "rejected", "rule_denied");
    }
    let listed: Vec<String> = req
        .headers
        .iter()
        .filter(|h| h.name.eq_ignore_ascii_case("connection"))
        .flat_map(|h| {
            String::from_utf8_lossy(h.value)
                .split(',')
                .map(|s| s.trim().to_ascii_lowercase())
                .collect::<Vec<_>>()
        })
        .collect();
    // Through the user's proxy, plain HTTP goes as an ordinary proxied request in absolute form,
    // not as a CONNECT: many proxies (Squid's default among them) allow CONNECT only to TLS ports.
    let target = match &scope.upstream {
        Some(_) => &url[..url::Position::AfterQuery],
        None => &url[url::Position::BeforePath..url::Position::AfterQuery],
    };
    let mut out = format!("{method} {target} HTTP/1.1\r\n");
    for h in req.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        if HOP_BY_HOP.contains(&name.as_str()) || listed.contains(&name) {
            continue;
        }
        out.push_str(h.name);
        out.push_str(": ");
        out.push_str(&String::from_utf8_lossy(h.value));
        out.push_str("\r\n");
    }
    if let Some(auth) = scope.upstream.as_ref().and_then(|u| u.auth.as_ref()) {
        out.push_str(&format!("Proxy-Authorization: {auth}\r\n"));
    }
    // One request per connection: the destination closes after its answer, and so do we.
    out.push_str("Connection: close\r\n\r\n");
    let conn = match &scope.upstream {
        Some(proxy) => net::connect_proxy(proxy).await.map(|s| (s, None)),
        None => establish(scope, &host, port).await,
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
    ended(
        rec,
        relay::relay(sock, up, HTTP_IDLE, WRITE_TIMEOUT, live, true).await,
    );
}

/// The credential of a `Basic` proxy authorization: the password, or the user name when the
/// password is empty (clients differ in where they put a single secret).
fn basic_credential(value: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(value).ok()?.trim();
    let (scheme, data) = text.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let decoded = base64_decode(data.trim())?;
    let decoded = String::from_utf8(decoded).ok()?;
    let (user, pass) = decoded.split_once(':').unwrap_or((&decoded, ""));
    Some(if pass.is_empty() { user } else { pass }.to_string())
}

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_basic_credentials() {
        // "wt:secret" and "secret:" in base64.
        assert_eq!(
            basic_credential(b"Basic d3Q6c2VjcmV0").as_deref(),
            Some("secret")
        );
        assert_eq!(
            basic_credential(b"basic c2VjcmV0Og==").as_deref(),
            Some("secret")
        );
        assert_eq!(basic_credential(b"Bearer x"), None);
    }
}
