//! Reading the rules file (docs/outbound.md#the-rules-file). The app checks the file's trust and
//! sends the core the text it applies; the core reads it with the same checks and messages as
//! src/network/policy.js, so a file is valid in both or in neither.

use serde::Serialize;
use serde_json::{Map, Value};

use super::addresses::{Cidr, parse_cidr, parse_ip};
use super::destinations::{
    HostPattern, PROTOCOLS, integer, js_len, parse_destination, parse_host_pattern,
    parse_port_range,
};
use super::{Mode, Scope};

const VERSION: i64 = 1;
const MAX_RULES: usize = 2000;
const MODES: &str = "monitor, standard, strict, offline";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Allow,
    Deny,
}

#[derive(Clone, Debug)]
pub struct Rule {
    pub id: String,
    pub action: Action,
    pub scope: Scope,
    pub host: Option<HostPattern>,
    pub cidr: Option<Cidr>,
    pub protocols: Option<Vec<String>>,
    pub ports: Option<Vec<(u16, u16)>>,
    pub internal: bool,
}

/// An upstream proxy the user declared: a connection to it is a hop to another app, not a
/// connection to an internal address (docs/outbound.md#upstream-proxies).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proxy {
    pub host: String,
    pub port: u16,
}

#[derive(Clone, Debug)]
pub struct Policy {
    pub mode: Mode,
    pub scopes: Vec<(Scope, Mode)>,
    pub rules: Vec<Rule>,
    pub proxies: Vec<Proxy>,
}

impl Default for Policy {
    /// The policy of a user who has no rules file: Monitor, which blocks nothing.
    fn default() -> Self {
        Policy {
            mode: Mode::Monitor,
            scopes: Vec::new(),
            rules: Vec::new(),
            proxies: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PolicyError {
    pub path: String,
    pub message: String,
}

type Errors = Vec<PolicyError>;

fn push(errors: &mut Errors, path: impl Into<String>, message: impl Into<String>) {
    errors.push(PolicyError {
        path: path.into(),
        message: message.into(),
    });
}

fn mode_of(value: Option<&Value>) -> Option<Mode> {
    serde_json::from_value(value?.clone()).ok()
}

fn non_empty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty() && js_len(s) <= 4096 && !s.chars().any(|c| c < '\u{20}' || c == '\u{7f}')
    })
}

fn unknown_keys(entry: &Map<String, Value>, keys: &[&str], at: &str, errors: &mut Errors) {
    for key in entry.keys() {
        if !keys.contains(&key.as_str()) {
            let path = if at.is_empty() {
                key.clone()
            } else {
                format!("{at}.{key}")
            };
            push(errors, path, "Unknown field.");
        }
    }
}

/// The scope named by `repository` or `worktree` on an entry, or the app's when neither is.
fn entry_scope(entry: &Map<String, Value>, at: &str, errors: &mut Errors) -> Option<Scope> {
    let (repository, worktree) = (entry.get("repository"), entry.get("worktree"));
    if repository.is_some() && worktree.is_some() {
        push(errors, at, "Use either repository or worktree, not both.");
        return None;
    }
    for (key, value) in [("repository", repository), ("worktree", worktree)] {
        if value.is_some_and(|v| !non_empty(v)) {
            push(
                errors,
                format!("{at}.{key}"),
                format!("{key} must be a non-empty string."),
            );
            return None;
        }
    }
    let text = |v: &Value| v.as_str().unwrap_or_default().to_string();
    Some(match (repository, worktree) {
        (Some(r), _) => Scope::Repository(text(r)),
        (_, Some(w)) => Scope::Worktree(text(w)),
        _ => Scope::App,
    })
}

fn parse_rule(value: &Value, at: &str, errors: &mut Errors) -> Option<Rule> {
    let Some(entry) = value.as_object() else {
        push(errors, at, "A rule must be an object.");
        return None;
    };
    let before = errors.len();
    unknown_keys(
        entry,
        &[
            "id",
            "action",
            "host",
            "cidr",
            "protocols",
            "ports",
            "internal",
            "repository",
            "worktree",
            "note",
        ],
        at,
        errors,
    );
    let id = entry
        .get("id")
        .filter(|v| non_empty(v))
        .and_then(Value::as_str);
    if id.is_none_or(|id| js_len(id) > 128) {
        push(
            errors,
            format!("{at}.id"),
            "id must be a non-empty string of at most 128 characters.",
        );
    }
    let action = match entry.get("action").and_then(Value::as_str) {
        Some("allow") => Some(Action::Allow),
        Some("deny") => Some(Action::Deny),
        _ => {
            push(
                errors,
                format!("{at}.action"),
                "action must be \"allow\" or \"deny\".",
            );
            None
        }
    };
    let (host_value, cidr_value) = (entry.get("host"), entry.get("cidr"));
    if host_value.is_none() == cidr_value.is_none() {
        push(errors, at, "A rule needs either host or cidr.");
    }
    let host = host_value.and_then(parse_host_pattern);
    if host_value.is_some() && host.is_none() {
        push(
            errors,
            format!("{at}.host"),
            "host must be a host name, *.name or an IP address.",
        );
    }
    let cidr = cidr_value.and_then(Value::as_str).and_then(parse_cidr);
    if cidr_value.is_some() && cidr.is_none() {
        push(
            errors,
            format!("{at}.cidr"),
            "cidr must be an address or address/prefix with no host bits set.",
        );
    }
    let mut protocols = None;
    if let Some(value) = entry.get("protocols") {
        let list = value.as_array().filter(|l| {
            !l.is_empty()
                && l.iter()
                    .all(|p| p.as_str().is_some_and(|p| PROTOCOLS.contains(&p)))
        });
        match list {
            Some(l) => {
                protocols = Some(
                    l.iter()
                        .filter_map(|p| p.as_str().map(String::from))
                        .collect(),
                )
            }
            None => push(
                errors,
                format!("{at}.protocols"),
                format!(
                    "protocols must be a non-empty list of {}.",
                    PROTOCOLS.join(", ")
                ),
            ),
        }
    }
    let mut ports = None;
    if let Some(value) = entry.get("ports") {
        let ranges: Option<Vec<(u16, u16)>> = value
            .as_array()
            .filter(|l| !l.is_empty())
            .and_then(|l| l.iter().map(parse_port_range).collect());
        match ranges {
            Some(r) => ports = Some(r),
            None => push(
                errors,
                format!("{at}.ports"),
                "ports must be a non-empty list of ports (1-65535) or \"from-to\" ranges.",
            ),
        }
    }
    let internal = entry.get("internal");
    if internal.is_some_and(|v| !v.is_boolean()) {
        push(
            errors,
            format!("{at}.internal"),
            "internal must be true or false.",
        );
    }
    let internal = internal == Some(&Value::Bool(true));
    // A rule on a range or an address already says which addresses it means, internal or not.
    if internal
        && (action != Some(Action::Allow)
            || host.as_ref().is_none_or(|h| parse_ip(&h.host).is_some()))
    {
        push(
            errors,
            format!("{at}.internal"),
            "internal is only for allow rules on host names.",
        );
    }
    if entry
        .get("note")
        .is_some_and(|v| v.as_str().is_none_or(|s| js_len(s) > 500))
    {
        push(
            errors,
            format!("{at}.note"),
            "note must be a string of at most 500 characters.",
        );
    }
    let scope = entry_scope(entry, at, errors);
    if errors.len() > before {
        return None;
    }
    Some(Rule {
        id: id?.to_string(),
        action: action?,
        scope: scope?,
        host,
        cidr,
        protocols,
        ports,
        internal,
    })
}

/// A list field that may be left out; null or anything else is not a list.
fn list<'a>(
    object: &'a Map<String, Value>,
    key: &str,
) -> Result<std::borrow::Cow<'a, [Value]>, ()> {
    match object.get(key) {
        None => Ok(std::borrow::Cow::Owned(Vec::new())),
        Some(Value::Array(items)) => Ok(std::borrow::Cow::Borrowed(items)),
        Some(_) => Err(()),
    }
}

/// Reads the rules file. Every problem is reported with where it is, and a file with any
/// problem gives no policy: applying part of it could allow what a dropped deny rule was there
/// to stop.
pub fn parse_policy(text: &str) -> Result<Policy, Errors> {
    let value: Value = serde_json::from_str(text).map_err(|e| {
        vec![PolicyError {
            path: String::new(),
            message: format!("Not valid JSON: {e}"),
        }]
    })?;
    let Some(object) = value.as_object() else {
        return Err(vec![PolicyError {
            path: String::new(),
            message: "The rules file must be an object.".into(),
        }]);
    };
    let mut errors = Vec::new();
    unknown_keys(
        object,
        &["version", "mode", "scopes", "rules", "proxies"],
        "",
        &mut errors,
    );
    if object.get("version").and_then(integer) != Some(VERSION) {
        push(
            &mut errors,
            "version",
            format!("version must be {VERSION}."),
        );
    }
    let mode = match object.get("mode") {
        None => Some(Mode::Monitor),
        value => mode_of(value),
    };
    if mode.is_none() {
        push(&mut errors, "mode", format!("mode must be one of {MODES}."));
    }
    let mut scopes: Vec<(Scope, Mode)> = Vec::new();
    match list(object, "scopes") {
        Err(()) => push(&mut errors, "scopes", "scopes must be a list."),
        Ok(items) => {
            for (i, entry) in items.iter().enumerate() {
                let at = format!("scopes[{i}]");
                let Some(entry) = entry.as_object() else {
                    push(&mut errors, at, "A scope must be an object.");
                    continue;
                };
                unknown_keys(entry, &["repository", "worktree", "mode"], &at, &mut errors);
                let mode = mode_of(entry.get("mode"));
                if mode.is_none() {
                    push(
                        &mut errors,
                        format!("{at}.mode"),
                        format!("mode must be one of {MODES}."),
                    );
                }
                match entry_scope(entry, &at, &mut errors) {
                    Some(Scope::App) => push(
                        &mut errors,
                        at,
                        "A scope needs repository or worktree; set the app's mode with mode.",
                    ),
                    Some(scope) if scopes.iter().any(|(other, _)| *other == scope) => {
                        push(&mut errors, at, "This scope is listed twice.")
                    }
                    // A scope with a bad mode is reported above and never applied: any error
                    // gives no policy.
                    Some(scope) => scopes.push((scope, mode.unwrap_or(Mode::Monitor))),
                    None => {}
                }
            }
        }
    }
    let mut rules: Vec<Rule> = Vec::new();
    match list(object, "rules") {
        Ok(items) if items.len() <= MAX_RULES => {
            for (i, entry) in items.iter().enumerate() {
                let Some(rule) = parse_rule(entry, &format!("rules[{i}]"), &mut errors) else {
                    continue;
                };
                if rules.iter().any(|other| other.id == rule.id) {
                    push(
                        &mut errors,
                        format!("rules[{i}].id"),
                        "Another rule has this id.",
                    );
                } else {
                    rules.push(rule);
                }
            }
        }
        _ => push(
            &mut errors,
            "rules",
            format!("rules must be a list of at most {MAX_RULES}."),
        ),
    }
    let mut proxies: Vec<Proxy> = Vec::new();
    match list(object, "proxies") {
        Err(()) => push(&mut errors, "proxies", "proxies must be a list."),
        Ok(items) => {
            for (i, entry) in items.iter().enumerate() {
                let at = format!("proxies[{i}]");
                let Some(entry) = entry.as_object() else {
                    push(&mut errors, at, "A proxy must be an object.");
                    continue;
                };
                unknown_keys(entry, &["host", "port"], &at, &mut errors);
                let tcp = Value::from("tcp");
                match parse_destination(Some(&tcp), entry.get("host"), entry.get("port")) {
                    None => push(
                        &mut errors,
                        at,
                        "A proxy needs a host and a port (1-65535).",
                    ),
                    Some(p) if proxies.iter().any(|o| o.host == p.host && o.port == p.port) => {
                        push(&mut errors, at, "This proxy is listed twice.")
                    }
                    Some(p) => proxies.push(Proxy {
                        host: p.host,
                        port: p.port,
                    }),
                }
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    Ok(Policy {
        mode: mode.unwrap_or(Mode::Monitor),
        scopes,
        rules,
        proxies,
    })
}
