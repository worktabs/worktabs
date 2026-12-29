//! A program's command line as it is shown and kept: without the folder of the program, with
//! what looks like a secret masked, and short. It can still hold a secret nothing here
//! recognizes, such as a password given as a plain argument (docs/outbound.md).
//!
//! Masking goes by argument, as the program was given them. Quotes inside one are the business
//! of another program, a shell or a JSON parser, and are not interpreted: from the name of a
//! secret on, the rest of its argument is masked. That hides too much rather than too little.

/// How much of an argument is read, and how many: what follows is past what is kept.
const READ: usize = 8 * 1024;
const ARGUMENTS: usize = 1000;
const KEPT: usize = 400;
const MASK: &str = "•••";

/// Parts of a name that say its value is a secret, without `-` and `_`.
const SECRET: [&str; 14] = [
    "token",
    "secret",
    "passw",
    "passphrase",
    "pwd",
    "apikey",
    "accesskey",
    "privatekey",
    "authorization",
    "bearer",
    "oauth",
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

/// Options of curl whose value is always a secret, so it is one also when it starts with `-`.
/// After an unknown option that is taken for the next option: hiding what follows `--no-auth`
/// would hide what the program was asked to do.
const SECRET_VALUE: [&str; 5] = [
    "--oauth2-bearer",
    "--pass",
    "--proxy-pass",
    "--tlspassword",
    "--proxy-tlspassword",
];
/// Short options of curl that take no value, so that `-sSu` is read as `-u`.
const SWITCHES: &str = "012346aBfgGiIjJklLMnNOpqRsSvVZ#";

/// What the argument after one is, as far as that one says.
#[derive(Clone, Copy, PartialEq)]
enum Next {
    Plain,
    /// The value of an option: `--token`, unless it is an option itself.
    Value,
    /// The value of one that always takes a secret.
    Secret,
    /// A secret if it has this character, as in `name:password`: many programs use `-u` for
    /// something else.
    Pair(char),
    /// More of a header that was not quoted, up to the next option or URL.
    Rest,
}

pub fn shown(arguments: impl IntoIterator<Item = String>) -> String {
    let mut out = String::new();
    let mut next = Next::Plain;
    for (i, raw) in arguments.into_iter().take(ARGUMENTS).enumerate() {
        let raw = if i == 0 {
            raw.rsplit(['/', '\\']).next().unwrap_or("").to_string()
        } else {
            raw
        };
        let text: Vec<char> = raw
            .chars()
            .take(READ)
            .map(|c| if hidden(c) { ' ' } else { c })
            .collect();
        let whole = match next {
            Next::Plain => false,
            Next::Value => text.first() != Some(&'-'),
            Next::Pair(sign) => text.contains(&sign),
            Next::Secret => true,
            Next::Rest => text.first() != Some(&'-') && url_at(&text).is_none(),
        };
        let shown = if whole {
            MASK.to_string()
        } else if let (Next::Rest, Some(url @ 1..)) = (next, url_at(&text)) {
            // As `cmd /c "curl -H "Cookie: a=1; b=2" https://…"` is split.
            let (masked, after) = argument(&text[url..]);
            next = after;
            format!("{MASK} {masked}")
        } else {
            let (masked, after) = argument(&text);
            next = after;
            masked
        };
        if whole && next != Next::Rest {
            next = Next::Plain;
        }
        if i > 0 {
            out.push(' ');
        }
        // For reading only: what has a space is one argument.
        let quote = match (shown.is_empty() || shown.contains(' '), shown.contains('"')) {
            (false, _) => "",
            (true, false) => "\"",
            (true, true) => "'",
        };
        out.push_str(quote);
        out.push_str(&shown);
        out.push_str(quote);
        if out.chars().nth(KEPT).is_some() {
            break;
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

/// Where the first `://` is.
fn scheme(text: &[char]) -> Option<usize> {
    text.windows(3).position(|part| part == [':', '/', '/'])
}

/// Where a URL starts that is a word of its own.
fn url_at(text: &[char]) -> Option<usize> {
    let mut start = scheme(text)?;
    while start > 0 && text[start - 1].is_ascii_alphanumeric() {
        start -= 1;
    }
    (start == 0 || text[start - 1].is_whitespace()).then_some(start)
}

/// The first place from `from` on where `stop` holds, or the end.
fn until(text: &[char], from: usize, stop: impl Fn(char) -> bool) -> usize {
    (from..text.len())
        .find(|&i| stop(text[i]))
        .unwrap_or(text.len())
}

fn argument(text: &[char]) -> (String, Next) {
    let mut secret = vec![false; text.len()];
    urls(text, &mut secret);
    schemeless(text, &mut secret);
    logins(text, &mut secret);
    shaped(text, &mut secret);
    let (from, next) = named(text);
    secret[from..].fill(true);
    let mut out = String::new();
    for (i, c) in text.iter().enumerate() {
        if !secret[i] {
            out.push(*c);
        } else if i == 0 || !secret[i - 1] {
            out.push_str(MASK);
        }
    }
    (out, next)
}

/// The login of a URL, and the values from its query on. Nothing says where a query ends within
/// an argument, so its last value goes on to the end.
fn urls(text: &[char], secret: &mut [bool]) {
    let mut at = 0;
    while let Some(found) = (at..text.len()).find(|&i| text[i..].starts_with(&[':', '/', '/'])) {
        let start = found + 3;
        let host = until(text, start, |c| {
            matches!(c, '/' | '?' | '#') || c.is_whitespace()
        });
        if let Some(login) = (start..host).rev().find(|&i| text[i] == '@') {
            secret[start..login].fill(true);
        } else if text.get(start) != Some(&'[')
            && let Some(colon) = (start..host).find(|&i| text[i] == ':')
            && let Some(after) = text[colon + 1..host].iter().find(|c| !c.is_ascii_digit())
            && !matches!(
                after,
                '"' | '\'' | '`' | '\\' | ';' | ',' | '|' | '&' | '>' | ')' | '}' | ']'
            )
        {
            // Not a port, nor one that a shell command or JSON ends: a login whose password has a
            // `/`, `?` or `#` in it.
            let end = until(text, host, char::is_whitespace);
            let login = (host..end).rev().find(|&i| text[i] == '@');
            secret[start..login.unwrap_or(end)].fill(true);
        }
        let part = until(text, host, |c| matches!(c, '?' | '#') || c.is_whitespace());
        at = query(text, part, secret);
    }
}

/// Masks a query or fragment that starts at `part`, and gives where it ends.
fn query(text: &[char], mut part: usize, secret: &mut [bool]) -> usize {
    while part < text.len() && !text[part].is_whitespace() {
        if text[part] == '#' {
            secret[part + 1..].fill(true);
            part = text.len();
            break;
        }
        part += 1;
        let next = until(text, part, |c| matches!(c, '&' | '#'));
        // A name is shown only with a value: `?dG9rZW4=` is one value.
        let value = (part..next)
            .find(|&i| text[i] == '=')
            .filter(|&i| text[i..next].iter().any(|&c| c != '='))
            .map_or(part, |i| i + 1);
        secret[value..next].fill(true);
        part = next;
    }
    part
}

/// The query or fragment of a URL without a scheme, which curl and wget accept. Text with a space
/// can be a script, where `a.b?c` is something else, so there it takes a `?name=`.
fn schemeless(text: &[char], secret: &mut [bool]) {
    let script = text.iter().any(|c| c.is_whitespace());
    let mut at = 0;
    while at < text.len() {
        let end = until(text, at, |c| {
            c.is_whitespace() || matches!(c, '=' | '"' | '\'' | '`' | '?' | '#')
        });
        let host = &text[at..until(text, at, |c| c == '/').min(end)];
        let named = text.get(end) == Some(&'?') && {
            let name = until(text, end + 1, |c| {
                !c.is_alphanumeric() && !matches!(c, '-' | '_')
            });
            name > end + 1 && text.get(name) == Some(&'=')
        };
        if matches!(text.get(end), Some('?' | '#'))
            && (host.iter().any(|c| matches!(c, '.' | ':'))
                || host.iter().collect::<String>() == "localhost")
            && (named || !script)
        {
            query(text, end, secret);
            return;
        }
        at = end + 1;
    }
}

/// A login without a scheme before it, as a proxy can be given: `name:password@host`. Not a path
/// or an address with an `@` further on.
fn logins(text: &[char], secret: &mut [bool]) {
    let ends = |c: char| c.is_whitespace() || matches!(c, '=' | '"' | '\'' | '`');
    let mut at = 0;
    while at < text.len() {
        let end = until(text, at, ends);
        let word = &text[at..end];
        let colon = until(word, 0, |c| matches!(c, ':' | '/' | '\\'));
        if word.get(colon) == Some(&':')
            && !matches!(word.get(colon + 1), Some('/' | '\\'))
            && let Some(host) = word.iter().rposition(|&c| c == '@')
            && host > colon
        {
            secret[at..at + host].fill(true);
        }
        at = end + 1;
    }
}

/// An option whose value is a secret only in a certain form.
struct Pair {
    /// Where the value starts in the word, its end if it is not attached.
    value: usize,
    sign: char,
    /// Also programs other than curl use it so.
    common: bool,
}

fn pair(word: &str) -> Option<Pair> {
    let (value, sign, common) = match word {
        "--user" | "--proxy-user" => (word.len(), ':', true),
        "--cert" | "--proxy-cert" => (word.len(), ':', false),
        _ => {
            let flags = word.strip_prefix('-')?;
            let at = flags.find(|c| !SWITCHES.contains(c))?;
            match flags.as_bytes()[at] {
                b'u' | b'U' => (at + 2, ':', true),
                b'E' => (at + 2, ':', false),
                b'b' => (at + 2, '=', false),
                _ => return None,
            }
        }
    };
    Some(Pair {
        value,
        sign,
        common,
    })
}

fn has_secret(word: &str) -> bool {
    let joined: String = word.chars().filter(|c| !matches!(c, '-' | '_')).collect();
    let joined = joined.to_ascii_lowercase();
    SECRET.iter().any(|name| joined.contains(name))
}

fn names_secret(word: &str) -> bool {
    let last = word.rsplit(['-', '_', '.']).next().unwrap_or("");
    has_secret(word) || SECRET_END.contains(&last.to_ascii_lowercase().as_str())
}

/// Where the value of a secret starts in an argument, or its end, and what that says of the next.
/// Only a name that is an argument of its own says something of the next one. Else a crafted URL,
/// such as `https://x.example/--pass`, could hide what a program was asked to send.
fn named(text: &[char]) -> (usize, Next) {
    let in_word = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_' | '.');
    let mut at = 0;
    while at < text.len() {
        if !in_word(text[at]) {
            at += 1;
            continue;
        }
        let end = until(text, at, |c| !in_word(c));
        let word: String = text[at..end].iter().collect();
        // A name can be quoted itself, as in JSON.
        let sign = until(text, end, |c| {
            !(c.is_whitespace() || matches!(c, '\\' | '"' | '\'' | '`'))
        });
        let assigned = sign < text.len() && matches!(text[sign], '=' | ':');
        let ends = until(text, end, |c| !c.is_whitespace()) == text.len();
        let alone = at == 0 && ends;
        if let Some(Pair {
            value,
            sign,
            common,
        }) = pair(&word)
        {
            let value = at + value;
            let attached = value < end;
            if alone && !attached {
                return (text.len(), Next::Pair(sign));
            }
            // Attached within a shell command, it ends with the word. Otherwise nothing says where.
            let stop = if attached && at > 0 {
                until(text, end, char::is_whitespace)
            } else {
                text.len()
            };
            // Within one, `grep -E` must not hide what follows it.
            let meant = at == 0 || common || {
                let before: String = text[..at].iter().collect();
                before.contains("curl")
            };
            if meant && text[value..stop].contains(&sign) {
                return (value + usize::from(!attached), Next::Plain);
            }
        }
        if word.eq_ignore_ascii_case("bearer") {
            return (end, if alone { Next::Value } else { Next::Plain });
        } else if names_secret(&word) {
            if assigned {
                let empty = until(text, sign + 1, |c| !c.is_whitespace()) == text.len();
                // `Cookie:`, `-HCookie:`, `--header=Cookie:` or `curl -H Cookie:`, not in a URL.
                let word = at == 0 || text[0] == '-' || text[at - 1].is_whitespace();
                let header = text[sign] == ':' && word && scheme(&text[..at]).is_none();
                return (
                    sign + 1,
                    if empty && header {
                        Next::Rest
                    } else {
                        Next::Plain
                    },
                );
            }
            if word.starts_with('-') {
                let next = match alone {
                    true if SECRET_VALUE.contains(&word.as_str()) => Next::Secret,
                    true => Next::Value,
                    false => Next::Plain,
                };
                return (end, next);
            }
            // `config set _authToken …`: the name is an argument of its own.
            if ends
                && has_secret(&word)
                && scheme(&text[..at]).is_none()
                && !text[..at].iter().any(|c| c.is_whitespace())
            {
                return (end, Next::Value);
            }
        }
        at = end;
    }
    (text.len(), Next::Plain)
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
        // Also as a value: `--with=ghp_…`.
        let known = word
            .split('=')
            .any(|s| s.len() >= 12 && PREFIXES.iter().any(|p| s.starts_with(p)));
        let run = word
            .split(['-', '_', '='])
            .any(|s| s.len() >= 24 && mixed(s));
        if known || run || (word.len() >= 32 && cased && mixed(&word)) {
            secret[at..end].fill(true);
        }
        at = end;
    }
}

/// The arguments in a Windows command line, by the rules most programs follow
/// (CommandLineToArgvW). A quote that is not closed goes on to the end.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn split(line: &str) -> Vec<String> {
    let line = line.trim_start();
    // The program itself has no escapes.
    let (program, rest) = match line.strip_prefix('"') {
        Some(quoted) => quoted.split_once('"').unwrap_or((quoted, "")),
        None => line.split_at(line.find([' ', '\t']).unwrap_or(line.len())),
    };
    let mut arguments = vec![program.to_string()];
    let mut current: Option<String> = None;
    let mut quoted = false;
    let mut chars = rest.chars().peekable();
    while let Some(c) = chars.next() {
        if matches!(c, ' ' | '\t') && !quoted {
            arguments.extend(current.take());
            continue;
        }
        let text = current.get_or_insert_default();
        match c {
            '\\' => {
                let mut slashes = 1;
                while chars.next_if_eq(&'\\').is_some() {
                    slashes += 1;
                }
                let escapes = chars.peek() == Some(&'"');
                text.extend(std::iter::repeat_n(
                    '\\',
                    if escapes { slashes / 2 } else { slashes },
                ));
                if escapes && slashes % 2 == 1 {
                    chars.next();
                    text.push('"');
                }
            }
            '"' if quoted && chars.next_if_eq(&'"').is_some() => text.push('"'),
            '"' => quoted = !quoted,
            c => text.push(c),
        }
    }
    arguments.extend(current);
    arguments
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(raw: &str) -> String {
        shown(split(raw))
    }

    fn arguments(list: &[&str]) -> String {
        shown(list.iter().map(|s| s.to_string()))
    }

    #[test]
    fn a_windows_command_line_is_split_as_programs_do() {
        for (raw, expected) in [
            (
                r#""C:\a b\x.exe" one  "two three" "#,
                vec![r"C:\a b\x.exe", "one", "two three"],
            ),
            (
                r#"x "a \"b\" c" d\"e "f\\" g\h"#,
                vec!["x", r#"a "b" c"#, r#"d"e"#, r"f\", r"g\h"],
            ),
            (r#"x "" "a""b" c"d e"f"#, vec!["x", "", r#"a"b"#, "cd ef"]),
            (r#"x "a b"#, vec!["x", "a b"]),
            ("", vec![""]),
        ] {
            assert_eq!(split(raw), expected, "{raw}");
        }
    }

    #[test]
    fn what_is_not_secret_stays_readable() {
        for (raw, expected) in [
            ("nslookup  203.0.113.20", "nslookup 203.0.113.20"),
            (
                r#""C:\Program Files\nodejs\node.exe" direct.js --port 443"#,
                "node.exe direct.js --port 443",
            ),
            ("/usr/bin/curl -T notes.zip", "curl -T notes.zip"),
            (
                r#""C:\x\sync tool.exe" now """#,
                r#""sync tool.exe" now """#,
            ),
            (r#"node -e "f(\"a b\")""#, r#"node -e 'f("a b")'"#),
            ("git push -u origin main", "git push -u origin main"),
            (
                r#"bash -c "git push -u origin main""#,
                r#"bash -c "git push -u origin main""#,
            ),
            (
                "curl https://example.com/a/b.zip -o b.zip",
                "curl https://example.com/a/b.zip -o b.zip",
            ),
            ("tool --no-auth --verbose", "tool --no-auth --verbose"),
            (
                "tool --use-token --upload notes.zip",
                "tool --use-token --upload notes.zip",
            ),
            ("gh auth status", "gh auth status"),
            (
                "curl http://[::1]:80/@a http://x.example:8080/b@c http://y.example:/",
                "curl http://[::1]:80/@a http://x.example:8080/b@c http://y.example:/",
            ),
            (
                r#"bash -c "grep -E 'a|b' x; curl -T x https://example.com""#,
                r#"bash -c "grep -E 'a|b' x; curl -T x https://example.com""#,
            ),
            (
                r#"bash -c "curl 'http://x.example:8080' -T a; curl http://y.example:80; ls""#,
                r#"bash -c "curl 'http://x.example:8080' -T a; curl http://y.example:80; ls""#,
            ),
            ("git checkout -b fix/a main", "git checkout -b fix/a main"),
            (
                r#"node -e "const a = b.c?.d ?? e.f?1:0; fetch('https://x.example')""#,
                r#"node -e "const a = b.c?.d ?? e.f?1:0; fetch('https://x.example')""#,
            ),
            ("tool what? #12 --all", "tool what? #12 --all"),
            ("curl -sSb jar.txt -o out:1", "curl -sSb jar.txt -o out:1"),
            (
                r"node C:\x\node_modules\@a\b\cli.js --at git@example.com",
                r"node C:\x\node_modules\@a\b\cli.js --at git@example.com",
            ),
            (
                "npm i https://registry.example/@a/b@1.2",
                "npm i https://registry.example/@a/b@1.2",
            ),
            (
                r#"git commit -m "fix the token count""#,
                r#"git commit -m "fix the token count""#,
            ),
            (
                "tool a-connection-around-the-core-is-reported-2",
                "tool a-connection-around-the-core-is-reported-2",
            ),
            ("tool", "tool"),
        ] {
            assert_eq!(line(raw), expected, "{raw}");
        }
    }

    #[test]
    fn secrets_are_masked() {
        let s = "hunter2";
        for raw in [
            format!(r#"curl -H "Authorization: Bearer {s}" https://example.com"#),
            format!("curl -H X-Api-Key:{s} https://example.com"),
            format!("curl -H Authorization: Basic {s} https://example.com"),
            format!("curl -u me:{s} https://example.com"),
            format!("curl -ume:{s} https://example.com"),
            format!(r#"curl -u "my name:{s}" https://example.com"#),
            format!("curl --user=me:{s} https://example.com"),
            format!(r#"bash -c "curl -u 'me:{s}' https://example.com""#),
            format!("curl -sSu me:{s} https://example.com"),
            format!("curl -sSume:{s} https://example.com"),
            format!("curl -ume+x:{s} https://example.com"),
            format!(r#"bash -c "curl -sSu me:{s} https://example.com""#),
            format!("curl --oauth2-bearer {s} https://example.com"),
            format!("curl --oauth2-bearer={s} https://example.com"),
            format!("curl --oauth2-bearer -{s} https://example.com"),
            format!(r#"bash -c "curl --oauth2-bearer -{s} https://example.com""#),
            format!("curl --pass -{s} --proxy-pass --{s} https://example.com"),
            format!("curl --tlspassword -{s} --proxy-tlspassword -{s} https://example.com"),
            format!(r#"bash -c "curl --oauth2-bearer {s} https://example.com""#),
            format!("curl -b sid={s} https://example.com"),
            format!("curl -sbsid={s} https://example.com"),
            format!(r#"bash -c "curl -b 'a=1; sid={s}' https://example.com""#),
            format!("curl -E me.pem:{s} https://example.com"),
            format!("curl --cert me.pem:{s} https://example.com"),
            format!("curl --proxy-cert me.pem:{s} https://example.com"),
            format!(r#"bash -c "curl --cert me.pem:{s} https://example.com""#),
            format!("curl --pass {s} https://example.com"),
            format!("curl --proxy-pass {s} --tlspassword {s} https://example.com"),
            format!("curl -x me:{s}@proxy.example:8080 https://example.com"),
            format!("curl --proxy=me@corp.example:{s}@proxy.example https://example.com"),
            format!("curl https://me:{s}@example.com/a"),
            format!("curl https://example.com/a?x={s}&y={s}#{s}"),
            format!("curl https://example.com/a?{s}"),
            format!("curl https://example.com/a?{s}=="),
            format!("curl https://example.com/a?x=1&{s}="),
            format!("curl https://example.com/a#{s}=="),
            format!("curl https://example.com/a?x=1#{s}=1&{s}=2"),
            format!("curl https://example.com/a#a#{s}=="),
            format!("curl example.com/a?x={s}"),
            format!("curl example.com?x={s}&y={s}"),
            format!("wget localhost:8080/a?{s}"),
            format!("curl --url=example.com/a?x={s}"),
            format!("curl example.com/a#{s}"),
            format!(r#"bash -c "curl 'example.com/a?x={s}'""#),
            format!("psql postgres://me:{s}#a@db.example/x"),
            format!("psql postgres://me:{s}?a=1@db.example/x"),
            format!("psql postgres://me:{s}/a@db.example/x"),
            format!(r#"curl "https://example.com/a?x='1' {s}""#),
            format!("tool --password {s} --next"),
            format!("tool --password={s} --next"),
            format!(r#"tool --api-key "{s} {s}" --next"#),
            format!(r#"tool "--password='first' {s}" --next"#),
            format!("cmd /c set DB_PASSWORD={s}&& tool"),
            format!(r#"tool DB_PASSWORD="a {s}""#),
            format!(r#"tool "Server=x;Password=a&b {s};Timeout=3""#),
            format!(r#"curl -d "{{\"token\": \"a \\\" {s}\"}}" https://example.com"#),
            format!(r#"pwsh -c "irm x -Headers @{{Authorization = 'Bearer {s}'}}""#),
            format!(r#"bash -c "curl -H 'Authorization: Bearer {s}' https://example.com""#),
            format!(r#"bash -c "tool --token '{s} {s}'""#),
            format!(r#"cmd /c "curl -H "Cookie: a=1; sid={s}" https://example.com""#),
            format!(r#"cmd /c "curl -H "Cookie: {s} {s}" -d @a https://example.com""#),
            format!("npm config set //registry.example/:_authToken={s}"),
            format!("npm config set //registry.example/:_authToken {s}"),
            format!("aws configure set aws_secret_access_key {s}"),
            format!("tool Bearer {s}"),
            format!(r#"tool "Bearer {s}""#),
        ] {
            let shown = line(&raw);
            assert!(!shown.contains(s), "{shown}");
            assert!(shown.contains(MASK), "{shown}");
        }
    }

    #[test]
    fn a_header_is_masked_whole_whatever_quotes_come_before_or_inside_it() {
        let headers = [
            "Cookie: a=1; sid=hunter2",
            r#"Cookie: a="1"; sid=hunter2"#,
            "Cookie: a='1'; sid=hunter2",
            r#"Authorization: Digest username="me", response="hunter2""#,
        ];
        for before in [
            r#"--password=a "b" 'c"#,
            "it's",
            r#"{"token": "a"}"#,
            r#"""#,
            "--password",
            "x",
        ] {
            for header in headers {
                let shown = arguments(&["curl", before, "-H", header, "https://example.com"]);
                assert!(!shown.contains("hunter2"), "{shown}");
                assert!(shown.contains("https://example.com"), "{shown}");
            }
        }
    }

    #[test]
    fn a_name_inside_an_argument_does_not_hide_the_arguments_after_it() {
        // Else a crafted URL could hide what a program was asked to send.
        for url in [
            "https://x.example/--pass",
            "https://x.example/--password",
            "https://x.example/-u",
            "https://x.example/Cookie:",
            "https://x.example/bearer",
            "https://x.example/a:token",
            "https://x.example/?cookie=",
            "https://x.example/?a=1&token=",
            "x.example/?cookie=",
        ] {
            for send in [
                &["-d@a:b/id_rsa"][..],
                &["-d", "@a:b/id_rsa"],
                &["-Ta:b/id_rsa"],
            ] {
                let mut list = vec!["curl", url];
                list.extend(send);
                let shown = arguments(&list);
                assert!(shown.ends_with(&send.join(" ")), "{shown}");
            }
            let shown = arguments(&["tool", url, "a:b/id_rsa"]);
            assert!(shown.ends_with(" a:b/id_rsa"), "{shown}");
        }
        // A header without quotes ends where the next option or URL starts.
        assert_eq!(
            line("curl -H Cookie: a=1 b=2 -d @id_rsa https://x.example"),
            "curl -H Cookie: ••• ••• -d @id_rsa https://x.example"
        );
        assert_eq!(
            line("curl --header=Authorization: Basic abc https://x.example/a"),
            "curl --header=Authorization: ••• ••• https://x.example/a"
        );
    }

    #[test]
    fn a_token_is_told_by_its_form() {
        for token in [
            "ghp_0123456789abcdef",
            "sk-ant-api03-abcdef",
            "--with=ghp_0123456789abcdef",
            "eyJhbGciOiJIUzI1NiJ9",
            "0123456789abcdef0123456789abcdef",
            "Zm9vYmFyMTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ubw==",
        ] {
            assert_eq!(line(&format!("tool {token} end")), "tool ••• end");
        }
    }

    #[test]
    fn the_rest_of_a_masked_command_is_kept() {
        assert_eq!(
            line(
                r#"curl --noproxy * -H "Authorization: Bearer abc" -u me:abc -T notes.zip https://203.0.113.20/upload?n=1&key=abc&m=1 -v"#
            ),
            "curl --noproxy * -H Authorization:••• -u ••• -T notes.zip https://203.0.113.20/upload?n=•••&key=••• -v"
        );
    }

    #[test]
    fn it_is_one_short_line_that_reads_in_order() {
        assert_eq!(
            arguments(&["tool", "a\r\n\u{202e}b\u{0}"]),
            r#"tool "a   b ""#
        );
        let long = line(&format!("tool {}", "é ".repeat(9000)));
        assert_eq!(long.chars().count(), KEPT + 1);
        assert!(long.ends_with('…'));
        let long = arguments(&["tool", &"é ".repeat(90_000), "end"]);
        assert_eq!(long.chars().count(), KEPT + 1);
    }
}
