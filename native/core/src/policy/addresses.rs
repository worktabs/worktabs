//! IP addresses and CIDR ranges for the outbound rules (docs/outbound.md#matching), and which
//! addresses are internal. The same behavior as src/network/addresses.js, which the shared
//! fixtures check while both exist; both follow wslproxy's destination filter.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    pub ip: IpAddr,
    pub prefix: u8,
}

/// An IPv4 or IPv6 literal, with or without brackets and an IPv6 zone. None for anything else,
/// host names included: names are matched by rules on names, and only addresses here.
pub fn parse_ip(text: &str) -> Option<IpAddr> {
    let mut value = text;
    if value.len() >= 2 && value.starts_with('[') && value.ends_with(']') {
        value = &value[1..value.len() - 1];
    }
    // A zone (fe80::1%eth0) names the interface, not the address. It exists only for IPv6.
    if value.contains(':')
        && let Some(zone) = value.find('%')
    {
        value = &value[..zone];
    }
    value.parse().ok()
}

/// The canonical spelling, so the same address is always written the same way in decisions and
/// history. IPv6 is written as the WHATWG URL parser (and so Chromium and the app) writes it:
/// RFC 5952 compression, and never the dotted form Rust uses for IPv4-mapped addresses.
pub fn format_ip(ip: &IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => format_v6(v6),
    }
}

fn format_v6(ip: &Ipv6Addr) -> String {
    let groups = ip.segments();
    // The first longest run of two or more zero groups is written as `::`.
    let (mut best, mut best_len) = (None, 1);
    let mut i = 0;
    while i < 8 {
        if groups[i] != 0 {
            i += 1;
            continue;
        }
        let start = i;
        while i < 8 && groups[i] == 0 {
            i += 1;
        }
        if i - start > best_len {
            best = Some(start);
            best_len = i - start;
        }
    }
    let hex = |part: &[u16]| {
        part.iter()
            .map(|g| format!("{g:x}"))
            .collect::<Vec<_>>()
            .join(":")
    };
    match best {
        Some(start) => format!(
            "{}::{}",
            hex(&groups[..start]),
            hex(&groups[start + best_len..])
        ),
        None => hex(&groups),
    }
}

/// `address/prefix`, or one address. None when the host bits are not zero: `10.0.0.1/8` is more
/// likely a typo than a deliberate `10.0.0.0/8`, and the rules file reports it.
pub fn parse_cidr(text: &str) -> Option<Cidr> {
    let (address, prefix) = match text.find('/') {
        Some(slash) => (&text[..slash], Some(&text[slash + 1..])),
        None => (text, None),
    };
    let ip = parse_ip(address)?;
    let bits = if ip.is_ipv4() { 32 } else { 128 };
    let prefix = match prefix {
        None => bits,
        Some(p) if (1..=3).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_digit()) => {
            p.parse().ok()?
        }
        Some(_) => return None,
    };
    if prefix > bits {
        return None;
    }
    let cidr = Cidr { ip, prefix };
    (masked(&cidr, &ip) == ip).then_some(cidr)
}

/// `ip` with the bits after the prefix of `cidr` cleared.
fn masked(cidr: &Cidr, ip: &IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(v4) => {
            let mask = u32::MAX
                .checked_shl(32 - u32::from(cidr.prefix))
                .unwrap_or(0);
            IpAddr::V4(Ipv4Addr::from(u32::from(*v4) & mask))
        }
        IpAddr::V6(v6) => {
            let mask = u128::MAX
                .checked_shl(128 - u32::from(cidr.prefix))
                .unwrap_or(0);
            IpAddr::V6(Ipv6Addr::from(u128::from(*v6) & mask))
        }
    }
}

fn in_cidr(cidr: &Cidr, ip: &IpAddr) -> bool {
    cidr.ip.is_ipv4() == ip.is_ipv4() && masked(cidr, ip) == cidr.ip
}

fn v6_in(ip: &Ipv6Addr, prefix: &str, bits: u8) -> bool {
    let base: Ipv6Addr = prefix.parse().expect("a valid prefix");
    in_cidr(
        &Cidr {
            ip: IpAddr::V6(base),
            prefix: bits,
        },
        &IpAddr::V6(*ip),
    )
}

/// The IPv4 address inside an IPv4-mapped, IPv4-compatible, well-known NAT64 or 6to4 address.
/// These reach an IPv4 host, so the IPv4 rules apply to them as well, in both directions:
/// `::ffff:10.0.0.1` is as internal as `10.0.0.1`, and a rule for `10.0.0.0/8` covers both.
pub fn embedded_ipv4(ip: &IpAddr) -> Option<Ipv4Addr> {
    let IpAddr::V6(v6) = ip else { return None };
    let b = v6.octets();
    let last = Ipv4Addr::new(b[12], b[13], b[14], b[15]);
    if v6_in(v6, "::ffff:0:0", 96) || v6_in(v6, "64:ff9b::", 96) {
        return Some(last);
    }
    // :: and ::1 are the IPv6 unspecified and loopback addresses, not IPv4-compatible ones.
    if v6_in(v6, "::", 96) && (b[12] != 0 || b[13] != 0 || b[14] != 0 || b[15] > 1) {
        return Some(last);
    }
    if v6_in(v6, "2002::", 16) {
        return Some(Ipv4Addr::new(b[2], b[3], b[4], b[5]));
    }
    None
}

/// Checked in order, so the narrower class wins (255.255.255.255 is `broadcast`, not
/// `reserved`). Everything but `public` counts as internal.
const RANGES: &[(&str, &str)] = &[
    ("unspecified", "0.0.0.0/32"),
    ("broadcast", "255.255.255.255/32"),
    ("loopback", "127.0.0.0/8"),
    ("private", "10.0.0.0/8"),
    ("private", "172.16.0.0/12"),
    ("private", "192.168.0.0/16"),
    // Carrier-grade NAT (RFC 6598)
    ("shared", "100.64.0.0/10"),
    ("link-local", "169.254.0.0/16"),
    ("multicast", "224.0.0.0/4"),
    // Special-purpose ranges (RFC 6890, not all of it): "this network", IETF protocol
    // assignments, the three documentation ranges, benchmarking, the deprecated 6to4 relay and
    // future use.
    ("reserved", "0.0.0.0/8"),
    ("reserved", "192.0.0.0/24"),
    ("reserved", "192.0.2.0/24"),
    ("reserved", "198.51.100.0/24"),
    ("reserved", "203.0.113.0/24"),
    ("reserved", "198.18.0.0/15"),
    ("reserved", "192.88.99.0/24"),
    ("reserved", "240.0.0.0/4"),
    ("unspecified", "::/128"),
    ("loopback", "::1/128"),
    ("link-local", "fe80::/10"),
    ("unique-local", "fc00::/7"),
    ("multicast", "ff00::/8"),
];

/// What `ip` is used for. `host` holds this machine's own addresses: a public address of the
/// machine itself still reaches its local services, so it is internal too (`host`).
pub fn address_class(ip: &IpAddr, host: &[IpAddr]) -> &'static str {
    for (name, text) in RANGES {
        if in_cidr(&parse_cidr(text).expect("a valid range"), ip) {
            return name;
        }
    }
    if let Some(inner) = embedded_ipv4(ip) {
        let class = address_class(&IpAddr::V4(inner), host);
        if class != "public" {
            return class;
        }
    }
    if is_host_address(ip, host) {
        "host"
    } else {
        "public"
    }
}

pub fn is_internal(ip: &IpAddr, host: &[IpAddr]) -> bool {
    address_class(ip, host) != "public"
}

/// Whether `ip` is one of this machine's own addresses, whatever its range.
pub fn is_host_address(ip: &IpAddr, host: &[IpAddr]) -> bool {
    host.contains(ip)
}

/// Whether a rule's range covers `ip`, applying the same IPv4 range to an embedded IPv4 address.
pub fn cidr_covers(cidr: &Cidr, ip: &IpAddr) -> bool {
    in_cidr(cidr, ip) || embedded_ipv4(ip).is_some_and(|inner| in_cidr(cidr, &IpAddr::V4(inner)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ipv6_as_urls_do() {
        let f = |t: &str| format_ip(&parse_ip(t).unwrap());
        assert_eq!(f("::ffff:1.2.3.4"), "::ffff:102:304");
        assert_eq!(f("[0:0:0:0:0:0:0:1]"), "::1");
        assert_eq!(f("1:0:0:1:0:0:0:1"), "1:0:0:1::1");
        assert_eq!(f("1:0:0:2:0:0:3:4"), "1::2:0:0:3:4");
        assert_eq!(f("fe80::1%eth0"), "fe80::1");
        assert_eq!(f("1:2:3:4:5:6:0:8"), "1:2:3:4:5:6:0:8");
        assert!(parse_ip("01.2.3.4").is_none());
    }

    #[test]
    fn ranges_need_clear_host_bits() {
        assert!(parse_cidr("10.0.0.0/8").is_some());
        assert!(parse_cidr("10.0.0.1/8").is_none());
        assert!(parse_cidr("::/0").is_some());
        assert!(parse_cidr("10.0.0.0/33").is_none());
        assert!(parse_cidr("10.0.0.0/0008").is_none());
    }
}
