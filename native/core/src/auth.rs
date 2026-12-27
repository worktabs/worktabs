//! The scope token: how a client proves it was started by the worktree whose listener it uses.
//!
//! The app makes the token and passes it in `openScope`, so a restarted core takes the same
//! token and running tabs keep working. Clients send it as the password (or user name) of the
//! proxy URL: `Proxy-Authorization: Basic` for HTTP, RFC 1929 for SOCKS5.

/// Whether a request carried the scope's token. Recorded with every connection, and only
/// `Valid` is ever relayed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Token {
    Valid,
    Missing,
    Wrong,
}

impl Token {
    pub fn as_str(self) -> &'static str {
        match self {
            Token::Valid => "valid",
            Token::Missing => "missing",
            Token::Wrong => "wrong",
        }
    }

    /// Compares in constant time for tokens of the same length, so the time a refusal takes
    /// says nothing about how much of a guess was right. The length is not secret: every
    /// token the app makes has the same one.
    pub fn check(expected: &str, credential: Option<&str>) -> Token {
        match credential {
            None => Token::Missing,
            Some(given) if ct_eq(expected.as_bytes(), given.as_bytes()) => Token::Valid,
            Some(_) => Token::Wrong,
        }
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let diff = a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y));
    // black_box keeps the optimizer from turning the fold back into an early exit.
    std::hint::black_box(diff) == 0
}

/// A token the app may pass: long enough to guess at no useful rate, and only characters that
/// need no escaping in a URL's user info, so every client sends it back unchanged.
pub fn valid_token(token: &str) -> bool {
    (32..=128).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The credential of a `Basic` proxy authorization: the password, or the user name when the
/// password is empty (clients differ in where they put a single secret).
pub fn basic_credential(value: &[u8]) -> Option<String> {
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

    #[test]
    fn checks_tokens() {
        let t = "a".repeat(32);
        assert_eq!(Token::check(&t, Some(&t)), Token::Valid);
        assert_eq!(Token::check(&t, None), Token::Missing);
        assert_eq!(Token::check(&t, Some("a")), Token::Wrong);
        assert_eq!(Token::check(&t, Some(&"b".repeat(32))), Token::Wrong);
    }

    #[test]
    fn accepts_only_url_safe_tokens_of_useful_length() {
        assert!(valid_token(&"0f".repeat(16)));
        assert!(!valid_token("short"));
        assert!(!valid_token(&format!("{}@", "a".repeat(32))));
        assert!(!valid_token(&"a".repeat(129)));
    }
}
