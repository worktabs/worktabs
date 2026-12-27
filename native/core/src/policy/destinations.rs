//! Where a connection goes: host names in one spelling, and the protocols and ports rules name
//! (docs/outbound.md#matching). The same behavior as src/network/destinations.js.

use serde::Serialize;
use serde_json::Value;

use super::addresses::{format_ip, parse_ip};

pub const PROTOCOLS: &[&str] = &["http", "https", "ws", "wss", "tcp", "udp"];

fn default_port(protocol: &str) -> Option<u16> {
    match protocol {
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Destination {
    pub protocol: String,
    pub host: String,
    pub port: u16,
}

/// A host pattern of a rule: an exact name, or `*.example.com` for the names under it (not the
/// name itself), or an IP literal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostPattern {
    pub host: String,
    pub subdomains: bool,
}

/// Lengths as the app counts them (UTF-16 units), so a limit means the same on both sides.
pub fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// JavaScript's `\s`, which differs from Rust's `char::is_whitespace` (U+FEFF, U+0085).
fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// A whole number, as JavaScript's `Number.isInteger` sees one: `443.0` counts.
pub fn integer(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return Some(n);
    }
    let f = value.as_f64()?;
    (f.fract() == 0.0 && f.abs() < 9.0e15).then_some(f as i64)
}

fn port_of(value: &Value) -> Option<u16> {
    integer(value)
        .filter(|n| (1..=65535).contains(n))
        .map(|n| n as u16)
}

/// A host in the one spelling rules and history use: lower case, without a trailing dot, IDN as
/// punycode, IPv4 in dotted decimal and IPv6 without brackets in its canonical form. The url
/// crate follows the WHATWG URL standard as Chromium does, so `127.1` and `0x7f.0.0.1` cannot
/// pass for names. None for anything that is not a host (a path, credentials, a port, spaces).
pub fn normalize_host(text: &str) -> Option<String> {
    if text.is_empty()
        || js_len(text) > 255
        || text
            .chars()
            .any(|c| js_space(c) || matches!(c, '/' | '?' | '#' | '@' | '\\'))
    {
        return None;
    }
    if text.contains(':') {
        return parse_ip(text)
            .filter(|ip| ip.is_ipv6())
            .map(|ip| format_ip(&ip));
    }
    let url = url::Url::parse(&format!("http://{text}/")).ok()?;
    let mut host = url.host_str()?.to_string();
    if host.ends_with('.') {
        host.pop();
    }
    if host.is_empty() || host.starts_with('[') {
        return None;
    }
    Some(match parse_ip(&host) {
        Some(ip) => format_ip(&ip),
        None => host,
    })
}

/// A destination from its parts, with the protocol's default port when none is given (`port`
/// absent, not null). None when a part is not valid.
pub fn parse_destination(
    protocol: Option<&Value>,
    host: Option<&Value>,
    port: Option<&Value>,
) -> Option<Destination> {
    let name = protocol
        .and_then(Value::as_str)
        .map(str::to_lowercase)
        .unwrap_or_default();
    if !PROTOCOLS.contains(&name.as_str()) {
        return None;
    }
    let host = normalize_host(host?.as_str()?)?;
    let port = match port {
        None => default_port(&name)?,
        Some(value) => port_of(value)?,
    };
    Some(Destination {
        protocol: name,
        host,
        port,
    })
}

/// A destination given as an object with `protocol`, `host` and `port`.
pub fn destination_from(value: &Value) -> Option<Destination> {
    let object = value.as_object()?;
    parse_destination(
        object.get("protocol"),
        object.get("host"),
        object.get("port"),
    )
}

pub fn parse_host_pattern(value: &Value) -> Option<HostPattern> {
    let text = value.as_str()?;
    let subdomains = text.starts_with("*.");
    let host = normalize_host(if subdomains { &text[2..] } else { text })?;
    if subdomains && parse_ip(&host).is_some() {
        return None;
    }
    Some(HostPattern { host, subdomains })
}

pub fn host_matches(pattern: &HostPattern, host: &str) -> bool {
    if pattern.subdomains {
        host.len() > pattern.host.len()
            && host.ends_with(&pattern.host)
            && host.as_bytes()[host.len() - pattern.host.len() - 1] == b'.'
    } else {
        host == pattern.host
    }
}

/// A port list entry: a port, or a `from-to` range.
pub fn parse_port_range(entry: &Value) -> Option<(u16, u16)> {
    if let Some(port) = port_of(entry) {
        return Some((port, port));
    }
    let (from, to) = entry.as_str()?.split_once('-')?;
    let number = |part: &str| {
        ((1..=5).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
            .filter(|n| (1..=65535).contains(n))
            .map(|n| n as u16)
    };
    let (from, to) = (number(from)?, number(to)?);
    (from <= to).then_some((from, to))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_have_one_spelling() {
        assert_eq!(
            normalize_host("Example.COM.").as_deref(),
            Some("example.com")
        );
        assert_eq!(normalize_host("127.1").as_deref(), Some("127.0.0.1"));
        assert_eq!(normalize_host("0x7f.0.0.1").as_deref(), Some("127.0.0.1"));
        assert_eq!(normalize_host("[::1]").as_deref(), Some("::1"));
        assert_eq!(
            normalize_host("bücher.example").as_deref(),
            Some("xn--bcher-kva.example")
        );
        assert_eq!(normalize_host("a b"), None);
        assert_eq!(normalize_host("user@host"), None);
        assert_eq!(normalize_host("host:80"), None);
    }

    #[test]
    fn subdomains_do_not_include_the_name() {
        let p = parse_host_pattern(&Value::from("*.example.com")).unwrap();
        assert!(host_matches(&p, "a.example.com"));
        assert!(!host_matches(&p, "example.com"));
        assert!(!host_matches(&p, "notexample.com"));
    }
}
