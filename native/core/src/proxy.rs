//! One client connection: telling HTTP from SOCKS5, checking the scope token, reaching the
//! destination, relaying, and reporting how it ended.
//!
//! The token decides whether a connection is relayed at all: a connection without the scope's
//! token is never relayed, since it could be any process on this machine claiming a worktree it
//! does not belong to. Then the rules decide the destination (`admit`): on a scope that
//! enforces, a denied connection is refused before anything is sent; on one that only records,
//! it goes ahead and the event says what the rules would have done.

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
use crate::gate::{Answer, Guard};
use crate::net::{self, Failure};
use crate::policy::addresses::parse_ip;
use crate::policy::destinations::{Destination, normalize_host};
use crate::policy::{Decision, Request, Target, Verdict};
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
    /// What the rules decided, once the destination was known and the token shown.
    decision: Option<Decision>,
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
        decision: None,
    };
    serve(&core, &scope, sock, id, &live, &mut rec).await;
    if rec.decision.is_none() {
        rec.decision = unadmitted(&core, &scope, &rec);
    }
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
        "decision": rec.decision,
        "enforced": scope.enforce,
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

/// The protocol a rule would name: plain HTTP is `http`; a tunnel is judged by its port, since
/// the core never looks inside it (`https` on 443, `http` on 80, else `tcp`).
pub fn protocol_of(method: &str, port: u16) -> &'static str {
    match (method, port) {
        ("HTTP", _) => "http",
        (_, 443) => "https",
        (_, 80) => "http",
        _ => "tcp",
    }
}

/// What the rules would have said about a connection refused before they were asked (for its
/// token): recorded, never acted on, and without a lookup the connection never needed.
fn unadmitted(core: &Core, scope: &ScopeInfo, rec: &Record) -> Option<Decision> {
    let (host, port) = (rec.host.as_deref()?, rec.port?);
    let decision = match normalize_host(host).filter(|_| port != 0) {
        Some(host) => {
            let request = Request {
                source: scope.source.clone(),
                destination: Destination {
                    protocol: protocol_of(rec.method, port).into(),
                    host,
                    port,
                },
                addresses: Vec::new(),
                target: Target::None,
            };
            core.decide(scope, &request, None, false)
        }
        None => Decision::invalid(),
    };
    Some(decision.recorded())
}

/// A connection the rules let through: the addresses it may use (of the destination, or of the
/// user's proxy), and on a scope that enforces, what it takes to decide it again later. On a
/// scope that only records, `recorded` is the request to decide again for the address actually
/// reached, since the connection may use any address of the name.
struct Admitted {
    addrs: Vec<IpAddr>,
    guard: Option<Guard>,
    recorded: Option<Request>,
}

/// Why a connection was not made: refused by the rules, or the destination could not be
/// reached at all.
enum Stop {
    Blocked(&'static str),
    Failed(Failure),
}

async fn lookup(core: &Core, host: &str, port: u16) -> Result<Vec<IpAddr>, Failure> {
    match parse_ip(host) {
        Some(ip) => Ok(vec![ip]),
        None => {
            let found = core.resolver.resolve(host, port).await?;
            core.names.lock().unwrap().add(host, &found);
            Ok(found)
        }
    }
}

/// Decides a connection before it is made. A name is resolved once, here, and every address is
/// judged; the connection then uses only the addresses the rules allowed, so a second lookup
/// cannot swap in another (DNS rebinding). Through the user's proxy, the proxy counts as a
/// declared upstream proxy and the target the core asks it for is decided by itself.
async fn admit(
    core: &Core,
    scope: &ScopeInfo,
    id: u64,
    rec: &mut Record,
    host: &str,
    port: u16,
) -> Result<Admitted, Stop> {
    let destination = normalize_host(host)
        .filter(|_| port != 0)
        .map(|h| Destination {
            protocol: protocol_of(rec.method, port).into(),
            host: h,
            port,
        });
    let unreachable = |rec: &mut Record, decision: Decision, f: Failure| {
        rec.decision = Some(if scope.enforce {
            decision
        } else {
            decision.recorded()
        });
        Stop::Failed(f)
    };
    let (request, proxy, addrs) = match &scope.upstream {
        Some(up) => {
            let proxy_host = normalize_host(&up.host).unwrap_or_else(|| up.host.clone());
            let addrs = match lookup(core, &up.host, up.port).await {
                Ok(a) => a,
                Err(f) => return Err(unreachable(rec, Decision::invalid(), f)),
            };
            let request = Request {
                source: scope.source.clone(),
                destination: Destination {
                    protocol: "tcp".into(),
                    host: proxy_host.clone(),
                    port: up.port,
                },
                addresses: addrs.clone(),
                target: destination.map_or(Target::Invalid, Target::Some),
            };
            (request, Some((proxy_host, up.port)), addrs)
        }
        None => {
            let Some(destination) = destination else {
                // A target the rules cannot read is refused where the core enforces, and tried
                // as before where it only records.
                if scope.enforce {
                    rec.decision = Some(Decision::invalid());
                    return Err(Stop::Blocked("policy_denied"));
                }
                rec.decision = Some(Decision::invalid().recorded());
                let addrs = lookup(core, host, port).await.map_err(Stop::Failed)?;
                return Ok(Admitted {
                    addrs,
                    guard: None,
                    recorded: None,
                });
            };
            let mut request = Request {
                source: scope.source.clone(),
                destination,
                addresses: Vec::new(),
                target: Target::None,
            };
            // Where the core enforces, a name denied whatever it resolves to is refused before
            // the lookup: the query alone could carry data out.
            if scope.enforce
                && let Some(decision) = core.deny_before_lookup(scope, &request)
            {
                rec.decision = Some(decision);
                return Err(Stop::Blocked("policy_denied"));
            }
            match lookup(core, host, port).await {
                Ok(a) => request.addresses = a,
                Err(f) => {
                    let decision = core.decide(scope, &request, None, false);
                    return Err(unreachable(rec, decision, f));
                }
            }
            let addrs = request.addresses.clone();
            (request, None, addrs)
        }
    };
    let proxy_ref = proxy.as_ref().map(|(h, p)| (h.as_str(), *p));
    let decision = core.decide(scope, &request, proxy_ref, false);
    if !scope.enforce {
        rec.decision = Some(decision.recorded());
        return Ok(Admitted {
            addrs,
            guard: None,
            recorded: Some(request),
        });
    }
    let (decision, approved) = match decision.action {
        Verdict::Allow => (decision, false),
        Verdict::Deny => {
            rec.decision = Some(decision);
            return Err(Stop::Blocked("policy_denied"));
        }
        Verdict::Prompt => {
            // The user approves the destination they are shown: through a proxy, the target.
            let asked = match &request.target {
                Target::Some(target) => target,
                _ => &request.destination,
            };
            let blocked = match core.ask(scope, id, asked).await {
                Answer::AllowOnce => None,
                Answer::Deny => Some("approval_denied"),
                Answer::Expired => Some("approval_expired"),
                Answer::Closed => Some("scope_closed"),
                Answer::Busy => Some("approval_busy"),
            };
            if let Some(reason) = blocked {
                // It was asked about and not allowed: recorded as denied, with the reason the
                // rules gave for asking and the outcome saying how the question ended.
                rec.decision = Some(Decision {
                    action: Verdict::Deny,
                    ..decision
                });
                return Err(Stop::Blocked(reason));
            }
            let again = core.decide(scope, &request, proxy_ref, true);
            if again.action != Verdict::Allow {
                rec.decision = Some(again);
                return Err(Stop::Blocked("policy_denied"));
            }
            (again, true)
        }
    };
    let allowed: Vec<IpAddr> = decision
        .addresses
        .iter()
        .filter_map(|a| parse_ip(a))
        .collect();
    rec.decision = Some(decision);
    if allowed.is_empty() {
        return Err(Stop::Blocked("policy_denied"));
    }
    let guard = Guard {
        request: Request {
            addresses: allowed.clone(),
            ..request
        },
        approved,
        local_services: Arc::clone(&scope.local_services),
        proxy,
    };
    Ok(Admitted {
        addrs: allowed,
        guard: Some(guard),
        recorded: None,
    })
}

/// The connection is open but nothing is relayed yet. `reached` is the address it opened to:
/// the destination's, or through the user's proxy the proxy's, which is the hop the request
/// names (the target stays unresolved). On a scope that only records, the decision becomes the
/// one for that address. On a scope that enforces, the connection is watched from now on, with
/// that address, and checked against the rules as they are now: they may have changed while it
/// was being set up, before `redecide` could see it. True when it must close before anything is
/// relayed.
fn connected(
    core: &Core,
    scope: &ScopeInfo,
    live: &Live,
    rec: &mut Record,
    admitted: Admitted,
    reached: IpAddr,
) -> bool {
    // Through the user's proxy the record names no destination address: the proxy resolved it.
    rec.ip = scope.upstream.is_none().then_some(reached);
    if let Some(request) = admitted.recorded {
        let request = Request {
            addresses: vec![reached],
            ..request
        };
        let proxy = scope
            .upstream
            .as_ref()
            .map(|_| (request.destination.host.as_str(), request.destination.port));
        rec.decision = Some(core.decide(scope, &request, proxy, false).recorded());
    }
    let Some(mut guard) = admitted.guard else {
        return false;
    };
    guard.request.addresses = vec![reached];
    // Registered before the check: a change after this point finds it in `redecide`, and one
    // before it is in the rules the check reads.
    let mut slot = live.guard.lock().unwrap();
    let denied = core.denies_now(&guard);
    *slot = Some(guard);
    match denied {
        Some(decision) => {
            rec.decision = Some(decision);
            true
        }
        None => false,
    }
}

/// Relays until either side ends, or until the rules change and now deny the connection.
async fn relay_watched(live: &Live, relay: impl std::future::Future<Output = End>) -> End {
    tokio::select! {
        end = relay => end,
        _ = live.cancel.notified() => End::Policy,
    }
}

/// Answers a connection that was not made, and records why.
async fn refuse(sock: &mut TcpStream, rec: &mut Record, stop: Stop) {
    match stop {
        Stop::Blocked(reason) => {
            respond(sock, "403 Forbidden").await;
            finish(rec, "rejected", reason);
        }
        Stop::Failed(f) => {
            respond(sock, f.http_status()).await;
            finish(rec, "error", f.reason());
        }
    }
}

/// Reaches the destination at the admitted addresses, directly or through the user's proxy.
/// Bytes the proxy sent after its reply belong to the client and are returned with the stream.
async fn establish(
    scope: &ScopeInfo,
    addrs: &[IpAddr],
    host: &str,
    port: u16,
) -> Result<(TcpStream, IpAddr, Vec<u8>), Failure> {
    if let Some(up) = &scope.upstream {
        return net::connect_upstream(up, addrs, host, port).await;
    }
    let (s, ip) = net::connect_any(addrs, port).await?;
    Ok((s, ip, Vec::new()))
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
    let admitted = match admit(core, scope, id, rec, &req.host, req.port).await {
        Ok(a) => a,
        Err(Stop::Blocked(reason)) => {
            let _ = socks::reply(&mut sock, socks::REP_NOT_ALLOWED).await;
            return finish(rec, "rejected", reason);
        }
        Err(Stop::Failed(f)) => {
            let _ = socks::reply(&mut sock, socks::REP_HOST_UNREACHABLE).await;
            return finish(rec, "error", f.reason());
        }
    };
    match establish(scope, &admitted.addrs, &req.host, req.port).await {
        Ok((up, ip, early)) => {
            if connected(core, scope, live, rec, admitted, ip) {
                let _ = socks::reply(&mut sock, socks::REP_NOT_ALLOWED).await;
                return finish(rec, "rejected", "policy_denied");
            }
            if socks::reply(&mut sock, socks::REP_OK).await.is_err()
                || sock.write_all(&early).await.is_err()
            {
                return finish(rec, "error", "reply_failed");
            }
            live.down
                .fetch_add(early.len() as u64, std::sync::atomic::Ordering::Relaxed);
            let relay = relay::relay(sock, up, TUNNEL_IDLE, WRITE_TIMEOUT, live, false);
            ended(rec, relay_watched(live, relay).await);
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
        let admitted = match admit(core, scope, id, rec, &host, port).await {
            Ok(a) => a,
            Err(stop) => return refuse(&mut sock, rec, stop).await,
        };
        let (mut up, ip, early) = match establish(scope, &admitted.addrs, &host, port).await {
            Ok(v) => v,
            Err(f) => {
                respond(&mut sock, f.http_status()).await;
                return finish(rec, "error", f.reason());
            }
        };
        if connected(core, scope, live, rec, admitted, ip) {
            return refuse(&mut sock, rec, Stop::Blocked("policy_denied")).await;
        }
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
        let relay = relay::relay(sock, up, TUNNEL_IDLE, WRITE_TIMEOUT, live, false);
        return ended(rec, relay_watched(live, relay).await);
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
    let admitted = match admit(core, scope, id, rec, &host, port).await {
        Ok(a) => a,
        Err(stop) => return refuse(&mut sock, rec, stop).await,
    };
    let listed = req.tokens("connection");
    // Through the user's proxy, plain HTTP goes as an ordinary proxied request in absolute form,
    // not as a CONNECT: many proxies (Squid's default among them) allow CONNECT only to TLS ports.
    let target = match &scope.upstream {
        Some(_) => &url[..url::Position::AfterQuery],
        None => &url[url::Position::BeforePath..url::Position::AfterQuery],
    };
    // The Host is the authority the rules decided, never the client's own header: another
    // name on the same address would otherwise get the request (RFC 9112 3.2.2 has a proxy
    // replace it too).
    let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let mut out = format!("{} {target} HTTP/1.1\r\nHost: {authority}\r\n", req.method);
    for (name, value) in &req.headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host" || HOP_BY_HOP.contains(&lower.as_str()) || listed.contains(&lower) {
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
        Some(proxy) => net::connect_proxy(proxy, &admitted.addrs).await,
        None => establish(scope, &admitted.addrs, &host, port)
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
    if connected(core, scope, live, rec, admitted, ip) {
        return refuse(&mut sock, rec, Stop::Blocked("policy_denied")).await;
    }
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
    let relay = relay::relay_halves(
        (cr, cw),
        (&mut sniff, uw),
        HTTP_IDLE,
        WRITE_TIMEOUT,
        live,
        true,
    );
    let end = relay_watched(live, relay).await;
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
