//! Reaching the destination: resolving it once, trying its addresses in a fair order, or
//! asking the user's own upstream proxy to do it.

use std::collections::VecDeque;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};

/// A hung resolver must not hold a connection forever.
const DNS_TIMEOUT: Duration = Duration::from_secs(5);
/// The whole budget for reaching a destination, across all of its addresses.
const CONNECT_TOTAL: Duration = Duration::from_secs(10);
/// One address gets at most this long, so an unreachable first family cannot use up the budget
/// before the other family is tried.
const CONNECT_ATTEMPT: Duration = Duration::from_secs(4);
const MAX_ADDRESSES: usize = 4;

/// Why a destination could not be reached, mapped by the callers to an HTTP status or a SOCKS
/// reply and to the outcome the app records.
#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    BadTarget(String),
    Dns(String),
    DnsTimeout,
    Connect(String),
    ConnectTimeout,
    Upstream(String),
    /// The user's proxy asked for a Basic login and refused the one in its URL (or there was
    /// none).
    UpstreamAuth,
    /// The user's proxy asked for a login the core cannot give (NTLM, Negotiate, Digest).
    UpstreamAuthUnsupported,
}

impl Failure {
    pub fn reason(&self) -> &'static str {
        match self {
            Failure::BadTarget(_) => "bad_target",
            Failure::Dns(_) => "dns_error",
            Failure::DnsTimeout => "dns_timeout",
            Failure::Connect(_) => "connect_error",
            Failure::ConnectTimeout => "connect_timeout",
            Failure::Upstream(_) => "upstream_proxy_error",
            Failure::UpstreamAuth => "upstream_auth_failed",
            Failure::UpstreamAuthUnsupported => "upstream_auth_unsupported",
        }
    }

    pub fn http_status(&self) -> &'static str {
        match self {
            Failure::BadTarget(_) => "400 Bad Request",
            Failure::DnsTimeout | Failure::ConnectTimeout => "504 Gateway Timeout",
            _ => "502 Bad Gateway",
        }
    }
}

/// Splits `host:port`, accepting `[v6]:port`.
pub fn split_host_port(target: &str) -> Result<(String, u16), Failure> {
    let bad = || Failure::BadTarget(target.to_string());
    let (host, port) = if let Some(rest) = target.strip_prefix('[') {
        let (h, p) = rest.split_once("]:").ok_or_else(bad)?;
        (h, p)
    } else {
        let (h, p) = target.rsplit_once(':').ok_or_else(bad)?;
        if h.contains(':') {
            return Err(bad());
        }
        (h, p)
    };
    let port: u16 = port.parse().map_err(|_| bad())?;
    if host.is_empty() || port == 0 {
        return Err(bad());
    }
    Ok((host.to_string(), port))
}

/// IPv4 first, then the families alternate, keeping the resolver's order inside each family.
/// With a cap on attempts this leaves at least one address of each family to try.
pub fn interleave(addrs: Vec<IpAddr>) -> Vec<IpAddr> {
    let (v6, v4): (VecDeque<IpAddr>, VecDeque<IpAddr>) =
        addrs.into_iter().partition(|ip| ip.is_ipv6());
    let (mut v4, mut v6) = (v4, v6);
    let mut out = Vec::new();
    let mut prefer_v4 = true;
    while !v4.is_empty() && !v6.is_empty() {
        out.extend(if prefer_v4 {
            v4.pop_front()
        } else {
            v6.pop_front()
        });
        prefer_v4 = !prefer_v4;
    }
    out.extend(v4);
    out.extend(v6);
    out
}

pub async fn resolve(host: &str, port: u16) -> Result<Vec<IpAddr>, Failure> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(vec![ip]);
    }
    let found = timeout(DNS_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| Failure::DnsTimeout)?
        .map_err(|e| Failure::Dns(e.to_string()))?;
    let mut addrs: Vec<IpAddr> = Vec::new();
    for a in found {
        if !addrs.contains(&a.ip()) {
            addrs.push(a.ip());
        }
    }
    if addrs.is_empty() {
        return Err(Failure::Dns("no addresses".into()));
    }
    Ok(addrs)
}

/// Looks names up. The core resolves each name once per connection and judges the answer, so
/// tests can give it a resolver whose answers change between lookups.
pub trait Resolve: Send + Sync {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<IpAddr>, Failure>> + Send + 'a>>;
}

/// The system's resolver.
pub struct System;

impl Resolve for System {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<IpAddr>, Failure>> + Send + 'a>> {
        Box::pin(resolve(host, port))
    }
}

/// Connects one of the addresses that were resolved and judged, never a second lookup's
/// answer: that is what keeps a rule's decision bound to the address actually used.
pub async fn connect_any(addrs: &[IpAddr], port: u16) -> Result<(TcpStream, IpAddr), Failure> {
    let deadline = Instant::now() + CONNECT_TOTAL;
    let mut last = Failure::ConnectTimeout;
    for ip in interleave(addrs.to_vec()).into_iter().take(MAX_ADDRESSES) {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match timeout(
            left.min(CONNECT_ATTEMPT),
            TcpStream::connect(SocketAddr::new(ip, port)),
        )
        .await
        {
            Ok(Ok(s)) => {
                let _ = s.set_nodelay(true);
                return Ok((s, ip));
            }
            Ok(Err(e)) => last = Failure::Connect(e.to_string()),
            Err(_) => last = Failure::ConnectTimeout,
        }
    }
    Err(last)
}

/// The user's own proxy that a scope chains through.
#[derive(Clone, PartialEq)]
pub struct Upstream {
    pub host: String,
    pub port: u16,
    /// `Proxy-Authorization` built from the credentials in the proxy URL. It is the user's own
    /// proxy login, separate from the scope token, so it is sent only to that proxy and never
    /// put in an event (this type has no Debug for the same reason).
    pub auth: Option<String>,
}

pub fn base64_encode(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() {
                T[(n >> (18 - 6 * i) & 63) as usize] as char
            } else {
                '='
            });
        }
    }
    out
}

/// URL user info comes percent-encoded (`p%40ss`); the proxy expects the plain text.
pub fn percent_decode(text: &str) -> Vec<u8> {
    let b = text.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = b
            .get(i + 1..i + 3)
            .and_then(|h| std::str::from_utf8(h).ok());
        match hex
            .filter(|_| b[i] == b'%')
            .and_then(|h| u8::from_str_radix(h, 16).ok())
        {
            Some(v) => {
                out.push(v);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    out
}

/// A plain connection to the user's proxy at the addresses that were judged, for requests it
/// forwards itself, with the proxy address it reached.
pub async fn connect_proxy(
    proxy: &Upstream,
    addrs: &[IpAddr],
) -> Result<(TcpStream, IpAddr), Failure> {
    connect_any(addrs, proxy.port).await
}

/// Opens a tunnel to `host:port` through the user's proxy with CONNECT. The proxy resolves the
/// name, so Worktabs only knows the name it asked for (the record says so with `via`). Bytes
/// the proxy sent after its reply head belong to the tunnel and are returned with it, along
/// with the proxy address it reached.
pub async fn connect_upstream(
    proxy: &Upstream,
    addrs: &[IpAddr],
    host: &str,
    port: u16,
) -> Result<(TcpStream, IpAddr, Vec<u8>), Failure> {
    let (mut s, ip) = connect_proxy(proxy, addrs).await?;
    let authority = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    let auth = match &proxy.auth {
        Some(value) => format!("Proxy-Authorization: {value}\r\n"),
        None => String::new(),
    };
    let req = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n{auth}\r\n");
    s.write_all(req.as_bytes())
        .await
        .map_err(|e| Failure::Upstream(e.to_string()))?;
    let (head, rest) = read_reply_head(&mut s).await?;
    match reply_status(&head)? {
        200 => Ok((s, ip, rest)),
        code => Err(refused(code, &head)),
    }
}

/// Reads a reply head from the user's proxy, and the bytes after it that came in the same
/// reads.
pub async fn read_reply_head(s: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>), Failure> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let read = async {
        loop {
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let rest = buf.split_off(pos + 4);
                return Ok((std::mem::take(&mut buf), rest));
            }
            if buf.len() > MAX_REPLY_HEAD {
                return Err(Failure::Upstream("reply head too large".into()));
            }
            match s.read(&mut chunk).await {
                Ok(0) => return Err(Failure::Upstream("closed before replying".into())),
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(e) => return Err(Failure::Upstream(e.to_string())),
            }
        }
    };
    timeout(CONNECT_TOTAL, read)
        .await
        .map_err(|_| Failure::Upstream("reply timed out".into()))?
}

const MAX_REPLY_HEAD: usize = 32 * 1024;

pub fn reply_status(head: &[u8]) -> Result<u16, Failure> {
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut reply = httparse::Response::new(&mut headers);
    match reply.parse(head) {
        Ok(httparse::Status::Complete(_)) => reply
            .code
            .ok_or_else(|| Failure::Upstream("no status".into())),
        _ => Err(Failure::Upstream("bad reply".into())),
    }
}

/// Why the user's proxy refused. A 407 is told apart by the logins it offers: a Basic one means
/// the login from the proxy URL was missing or wrong; any other kind (NTLM, Negotiate) is one
/// the core cannot give, which the app reports as an unsupported proxy.
pub fn refused(code: u16, head: &[u8]) -> Failure {
    if code != 407 {
        return Failure::Upstream(format!("refused with {code}"));
    }
    let mut headers = [httparse::EMPTY_HEADER; 64];
    let mut reply = httparse::Response::new(&mut headers);
    let _ = reply.parse(head);
    let basic = reply.headers.iter().any(|h| {
        h.name.eq_ignore_ascii_case("proxy-authenticate")
            && String::from_utf8_lossy(h.value)
                .trim_start()
                .to_ascii_lowercase()
                .starts_with("basic")
    });
    if basic {
        Failure::UpstreamAuth
    } else {
        Failure::UpstreamAuthUnsupported
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_targets() {
        assert_eq!(
            split_host_port("example.com:443").unwrap(),
            ("example.com".into(), 443)
        );
        assert_eq!(split_host_port("[::1]:8080").unwrap(), ("::1".into(), 8080));
        assert!(split_host_port("::1:80").is_err());
        assert!(split_host_port("example.com").is_err());
        assert!(split_host_port("example.com:0").is_err());
    }

    #[test]
    fn tells_upstream_logins_apart() {
        let basic = b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"corp\"\r\n\r\n";
        assert_eq!(refused(407, basic), Failure::UpstreamAuth);
        let ntlm = b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: NTLM\r\nProxy-Authenticate: Negotiate\r\n\r\n";
        assert_eq!(refused(407, ntlm), Failure::UpstreamAuthUnsupported);
        assert_eq!(reply_status(b"HTTP/1.1 200 OK\r\n\r\n").unwrap(), 200);
    }

    #[test]
    fn interleaves_ipv4_first() {
        let v6a: IpAddr = "2001:db8::1".parse().unwrap();
        let v6b: IpAddr = "2001:db8::2".parse().unwrap();
        let v4: IpAddr = "192.0.2.1".parse().unwrap();
        assert_eq!(interleave(vec![v6a, v6b, v4]), vec![v4, v6a, v6b]);
    }
}
