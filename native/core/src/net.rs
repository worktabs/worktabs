//! Reaching the destination: resolving it once, trying its addresses in a fair order, or
//! asking the user's own upstream proxy to do it.

use std::collections::VecDeque;
use std::net::{IpAddr, SocketAddr};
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

/// Connects one of the addresses that were resolved (and, later, judged), never a second
/// lookup's answer: that is what keeps a rule's decision bound to the address actually used.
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

/// Opens a tunnel to `host:port` through the user's proxy with CONNECT. The proxy resolves the
/// name, so Worktabs only knows the name it asked for (the record says so with `via`).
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

/// A plain connection to the user's proxy, for requests it forwards itself.
pub async fn connect_proxy(proxy: &Upstream) -> Result<TcpStream, Failure> {
    let addrs = resolve(&proxy.host, proxy.port).await?;
    Ok(connect_any(&addrs, proxy.port).await?.0)
}

pub async fn connect_upstream(
    proxy: &Upstream,
    host: &str,
    port: u16,
) -> Result<TcpStream, Failure> {
    let mut s = connect_proxy(proxy).await?;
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
    // Read the reply head byte by byte so no tunnel bytes after it are swallowed.
    let mut head = Vec::new();
    let read = async {
        let mut b = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if head.len() > 8192 || s.read(&mut b).await? == 0 {
                return Err(std::io::Error::other("bad reply"));
            }
            head.push(b[0]);
        }
        Ok(())
    };
    timeout(CONNECT_TOTAL, read)
        .await
        .map_err(|_| Failure::Upstream("reply timed out".into()))?
        .map_err(|e| Failure::Upstream(e.to_string()))?;
    let status = String::from_utf8_lossy(&head);
    let code = status.split_whitespace().nth(1).unwrap_or("");
    if code != "200" {
        return Err(Failure::Upstream(format!("refused with {code}")));
    }
    Ok(s)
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
    fn interleaves_ipv4_first() {
        let v6a: IpAddr = "2001:db8::1".parse().unwrap();
        let v6b: IpAddr = "2001:db8::2".parse().unwrap();
        let v4: IpAddr = "192.0.2.1".parse().unwrap();
        assert_eq!(interleave(vec![v6a, v6b, v4]), vec![v4, v6a, v6b]);
    }
}
