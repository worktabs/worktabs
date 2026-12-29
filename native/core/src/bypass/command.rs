//! A program's command line as it is shown and kept: without the folder of the program, with
//! what looks like a secret masked, and short. It can still hold a secret nothing here
//! recognizes, such as a password given as a plain argument (docs/outbound.md).

/// Read this far; a secret further on is past what is kept.
const READ: usize = 8 * 1024;
const KEPT: usize = 400;
const MASK: &str = "•••";

/// Parts of a name that say its value is a secret, without `-` and `_`.
const SECRET: [&str; 12] = [
    "token",
    "secret",
    "passw",
    "passphrase",
    "pwd",
    "apikey",
    "accesskey",
    "privatekey",
    "authorization",
    "credential",
    "cookie",
    "signature",
];
/// Names that say so only as a whole, or as the last part of one.
const SECRET_END: [&str; 5] = ["auth", "key", "sig", "pass", "pat"];
/// How well-known tokens start.
const PREFIXES: [&str; 11] = [
    "sk-",
    "ghp_",
    "gho_",
    "ghs_",
    "ghu_",
    "github_pat_",
    "glpat-",
    "xox",
    "AKIA",
    "eyJ",
    "npm_",
];

pub fn shown(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .take(READ)
        .map(|c| if hidden(c) { ' ' } else { c })
        .collect();
    let text: Vec<char> = without_folder(clean.trim()).chars().collect();
    let mut secret = vec![false; text.len()];
    urls(&text, &mut secret);
    named(&text, &mut secret);
    shaped(&text, &mut secret);
    let mut out = String::new();
    for (i, c) in text.iter().enumerate() {
        if !secret[i] {
            out.push(*c);
        } else if i == 0 || !secret[i - 1] {
            out.push_str(MASK);
        }
    }
    match out.char_indices().nth(KEPT) {
        Some((end, _)) => format!("{}…", &out[..end]),
        None => out,
    }
}

/// Characters that take no room or turn the text around, so a command cannot be made to read
/// like another one.
fn hidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{2069}' | '\u{feff}')
}

fn without_folder(line: &str) -> String {
    let (program, rest) = match line.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"').unwrap_or((quoted, "")),
        None => line.split_at(line.find(' ').unwrap_or(line.len())),
    };
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    if name.contains(' ') {
        format!("\"{name}\"{rest}")
    } else {
        format!("{name}{rest}")
    }
}

fn is_quote(c: char) -> bool {
    matches!(c, '"' | '\'' | '`')
}

/// The first place from `from` on where `stop` holds, or the end.
fn until(text: &[char], from: usize, stop: impl Fn(char) -> bool) -> usize {
    (from..text.len())
        .find(|&i| stop(text[i]))
        .unwrap_or(text.len())
}

/// Where the quote that starts at `at` ends: the next of its kind, or the end of the text. One
/// after a backslash, as in `"a \"b\" c"`, only ends one that starts so too.
fn closing(text: &[char], at: usize) -> usize {
    let escaped = |i: usize| i > 0 && text[i - 1] == '\\';
    (at + 1..text.len())
        .find(|&i| text[i] == text[at] && escaped(i) == escaped(at))
        .unwrap_or(text.len())
}

/// For each place inside a quote, where that quote ends. It is worked out before anything is
/// masked, so that no value that is stepped over can put it out of step.
fn quotes(text: &[char]) -> Vec<Option<usize>> {
    let mut ends = vec![None; text.len()];
    let mut at = 0;
    while at < text.len() {
        if is_quote(text[at]) {
            let end = closing(text, at);
            ends[at + 1..end].fill(Some(end));
            at = end;
        }
        at += 1;
    }
    ends
}

/// The login of a URL, the values of its query, and its fragment.
fn urls(text: &[char], secret: &mut [bool]) {
    let mut at = 0;
    while let Some(found) = (at..text.len()).find(|&i| text[i..].starts_with(&[':', '/', '/'])) {
        let start = found + 3;
        let end = until(text, start, |c| {
            c.is_whitespace() || is_quote(c) || matches!(c, '<' | '>')
        });
        let host_end = until(&text[..end], start, |c| matches!(c, '/' | '?' | '#'));
        if let Some(login) = (start..host_end).rev().find(|&i| text[i] == '@') {
            secret[start..login].fill(true);
        }
        let mut part = until(&text[..end], host_end, |c| matches!(c, '?' | '#'));
        while part < end {
            part += 1;
            let next = until(&text[..end], part, |c| matches!(c, '&' | '#'));
            let value = (part..next)
                .find(|&i| text[i] == '=')
                .map_or(part, |i| i + 1);
            secret[value..next].fill(true);
            part = next;
        }
        at = end;
    }
}

fn names_secret(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    let joined: String = lower.chars().filter(|c| !matches!(c, '-' | '_')).collect();
    let last = lower.rsplit(['-', '_', '.']).next().unwrap_or("");
    SECRET.iter().any(|name| joined.contains(name)) || SECRET_END.contains(&last)
}

/// The values of headers, options, variables and fields whose name says that they are secret.
fn named(text: &[char], secret: &mut [bool]) {
    let ends = quotes(text);
    let in_word = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '.');
    let mut at = 0;
    while at < text.len() {
        if !in_word(text[at]) {
            at += 1;
            continue;
        }
        let end = until(text, at, |c| !in_word(c));
        let word: String = text[at..end].iter().collect();
        let option = word.starts_with('-');
        let quoted = ends[at];
        at = end;
        // A name may be quoted itself, as in JSON.
        let after = until(text, end, |c| !(c == '\\' || is_quote(c)));
        let sign = until(text, after, |c| !c.is_whitespace());
        let assigned = sign < text.len() && matches!(text[sign], '=' | ':');
        let begin = if assigned { sign + 1 } else { end };
        let value = until(text, begin, |c| !(c.is_whitespace() || c == '\\'));
        if value >= text.len() {
            continue;
        }
        let login = matches!(word.as_str(), "-u" | "-U" | "--user" | "--proxy-user");
        let scheme = word.eq_ignore_ascii_case("bearer");
        let applies = if login {
            // Many programs have another use for these: only `name:password` is a login.
            let stop = if is_quote(text[value]) {
                closing(text, value)
            } else {
                until(text, value, char::is_whitespace)
            };
            text[value..stop].contains(&':')
        } else if word.len() > 2 && (word.starts_with("-u") || word.starts_with("-U")) {
            // `-uname:password`, in one piece.
            text.get(end) == Some(&':')
        } else if scheme {
            value > end
        } else {
            names_secret(&word) && (assigned || (option && value > end && text[value] != '-'))
        };
        if !applies {
            continue;
        }
        let header = assigned && text[sign] == ':';
        let lower = word.to_ascii_lowercase();
        let stop = if is_quote(text[value]) {
            closing(text, value)
        } else if assigned && let Some(end) = quoted {
            // It can have spaces and several parts: `"Cookie: a=1; b=2"`, `"PASSWORD=a b"`.
            end
        } else if header && (lower.contains("cookie") || lower.contains("authorization")) {
            // These have several parts, and nothing says where they end.
            text.len()
        } else {
            let stop = until(text, value, |c| {
                c.is_whitespace() || is_quote(c) || c == '&'
            });
            let first: String = text[value..stop].iter().collect();
            if ["bearer", "basic", "token"].contains(&first.to_ascii_lowercase().as_str()) {
                let next = until(text, stop, |c| !c.is_whitespace());
                until(text, next, |c| c.is_whitespace() || is_quote(c))
            } else {
                stop
            }
        };
        let from = value + usize::from(is_quote(text[value]));
        secret[from..stop].fill(true);
        at = stop;
    }
}

/// Text that looks like a token whatever it is given as: a known beginning, or long and mixed.
fn shaped(text: &[char], secret: &mut [bool]) {
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '=');
    let mut at = 0;
    while at < text.len() {
        if !part(text[at]) {
            at += 1;
            continue;
        }
        let end = until(text, at, |c| !part(c));
        let word: String = text[at..end].iter().collect();
        let mixed = |s: &str| {
            s.bytes().any(|b| b.is_ascii_digit()) && s.bytes().any(|b| b.is_ascii_alphabetic())
        };
        let cased = word.bytes().any(|b| b.is_ascii_uppercase())
            && word.bytes().any(|b| b.is_ascii_lowercase());
        let known = word.len() >= 12 && PREFIXES.iter().any(|p| word.starts_with(p));
        let run = word
            .split(['-', '_', '='])
            .any(|s| s.len() >= 24 && mixed(s));
        if known || run || (word.len() >= 32 && cased && mixed(&word)) {
            secret[at..end].fill(true);
        }
        at = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_not_secret_stays_readable() {
        for (raw, expected) in [
            ("nslookup  203.0.113.20", "nslookup  203.0.113.20"),
            (
                r#""C:\Program Files\nodejs\node.exe" direct.js --port 443"#,
                "node.exe direct.js --port 443",
            ),
            ("/usr/bin/curl -T notes.zip", "curl -T notes.zip"),
            (r#""C:\x\sync tool.exe" now"#, r#""sync tool.exe" now"#),
            ("git push -u origin main", "git push -u origin main"),
            (
                "curl https://example.com/a/b.zip -o b.zip",
                "curl https://example.com/a/b.zip -o b.zip",
            ),
            ("tool --no-auth --verbose", "tool --no-auth --verbose"),
            (
                "tool a-connection-around-the-core-is-reported-2",
                "tool a-connection-around-the-core-is-reported-2",
            ),
            ("", ""),
        ] {
            assert_eq!(shown(raw), expected);
        }
    }

    #[test]
    fn secrets_are_masked() {
        let s = "hunter2";
        for raw in [
            format!(r#"curl -H "Authorization: Bearer {s}" https://example.com"#),
            format!("curl -H 'X-Api-Key: {s}' https://example.com"),
            format!(r#"curl -H "Cookie: a=1; sid={s}" https://example.com"#),
            format!("curl -H Authorization:{s} https://example.com"),
            format!("curl -H Authorization: Basic {s} https://example.com"),
            format!("curl -u me:{s} https://example.com"),
            format!("curl -ume:{s} https://example.com"),
            format!("curl -u 'my name:{s}' https://example.com"),
            format!(r#"tool "DB_PASSWORD=a {s}""#),
            format!(r#"tool "Server=x;Password=a&b {s};Timeout=3""#),
            format!("curl https://me:{s}@example.com/a"),
            format!("curl https://example.com/a?x={s}&y={s}#{s}"),
            format!("curl https://example.com/a?{s}"),
            format!("tool --password {s} --next"),
            format!("tool --password={s} --next"),
            format!(r#"tool --api-key "{s} {s}" --next"#),
            format!("cmd /c set DB_PASSWORD={s}&& tool"),
            format!(r#"curl -d {{\"token\":\"{s}\"}} https://example.com"#),
            format!(r#"curl -d '{{"client_secret": "{s}"}}' https://example.com"#),
            format!(r#"pwsh -c "irm x -Headers @{{Authorization = 'Bearer {s}'}}""#),
            format!(r#"bash -c "curl -H 'Authorization: Bearer {s}' https://example.com""#),
            format!("npm config set //registry.example/:_authToken={s}"),
            format!("tool Bearer {s}"),
        ] {
            let shown = shown(&raw);
            assert!(!shown.contains(s), "{shown}");
            assert!(shown.contains(MASK), "{shown}");
        }
    }

    #[test]
    fn a_header_is_masked_whole_whatever_quotes_come_before_or_inside_it() {
        let s = "hunter2";
        for before in [
            r#"--user "me:hunter2""#,
            r#"--password "hunter2""#,
            "--password 'hunter2'",
            r#"--token "a \"hunter2\" hunter2""#,
            r#"-d "{\"token\": \"hunter2\"}""#,
            "it's",
            r#""it's""#,
            "",
        ] {
            for header in [
                format!(r#""Cookie: a=1; sid={s}""#),
                format!("'Cookie: a=1; sid={s}'"),
                format!(r#""Cookie: a=\"1\"; sid={s}""#),
                format!(r#"'Cookie: a="1"; sid={s}'"#),
                format!(r#""Authorization: Digest username=\"me\", response=\"{s}\"""#),
            ] {
                let shown = shown(&format!("curl {before} -H {header} https://example.com"));
                assert!(!shown.contains(s), "{before} {header}: {shown}");
            }
        }
        assert_eq!(
            shown(
                r#"curl --user "user:hunter2" -H "Cookie: a=1; sid=hunter2" https://example.com"#
            ),
            r#"curl --user "•••" -H "Cookie: •••" https://example.com"#
        );
    }

    #[test]
    fn a_token_is_told_by_its_form() {
        for token in [
            "ghp_0123456789abcdef",
            "sk-ant-api03-abcdef",
            "eyJhbGciOiJIUzI1NiJ9",
            "0123456789abcdef0123456789abcdef",
            "Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ubw==",
        ] {
            assert_eq!(shown(&format!("tool {token} end")), "tool ••• end");
        }
    }

    #[test]
    fn the_rest_of_a_masked_command_is_kept() {
        assert_eq!(
            shown(
                r#"curl --noproxy * -H "Authorization: Bearer abc" -T notes.zip https://203.0.113.20/upload?key=abc&n=1"#
            ),
            r#"curl --noproxy * -H "Authorization: •••" -T notes.zip https://203.0.113.20/upload?key=•••&n=•••"#
        );
    }

    #[test]
    fn it_is_one_short_line_that_reads_in_order() {
        assert_eq!(shown("tool a\r\n\u{202e}b\u{0}"), "tool a   b");
        let long = shown(&format!("tool {}", "é ".repeat(9000)));
        assert_eq!(long.chars().count(), KEPT + 1);
        assert!(long.ends_with('…'));
    }
}
