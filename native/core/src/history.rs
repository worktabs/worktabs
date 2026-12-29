//! Read immutable outbound history archives. The app owns rotation and the active file.
//! An unsupported encoding or damaged archive falls back to the app's recovery reader.
//! Never return the original line or include any of its fields in an error.

use crate::json::{object, optional_object};
use crate::policy::destinations::{js_len, normalize_host};
use flate2::read::MultiGzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, fs::File, io::Read, net::IpAddr, path::Path};

const MAX_UNPACKED: u64 = 128 * 1024 * 1024;
const MAX_SAFE: u64 = (1 << 53) - 1;
const MAX_HOSTS: usize = 5_000;
const INVALID: &str = "unsupported history archive";

/// Only these fields can reach the app, even when a file contains other data.
/// Borrow labels from the decompressed buffer. Paths may have escaped backslashes.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record<'a> {
    id: u64,
    time: u64,
    #[serde(default)]
    path: &'a str,
    outcome: &'a str,
    action: &'a str,
    #[serde(default)]
    reason: &'a str,
    rule: Option<String>,
    mode: Option<&'a str>,
    #[serde(default, deserialize_with = "optional_object")]
    matched: Option<Matched<'a>>,
    via: Option<&'a str>,
    handoff: Option<&'a str>,
    #[serde(default)]
    unresolved: bool,
    #[serde(default)]
    first: bool,
    prompt: Option<&'a str>,
    protocol: &'a str,
    // A scheme-only handoff or an unknown UDP peer must have two explicit nulls.
    #[serde(deserialize_with = "Option::deserialize")]
    host: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    port: Option<u16>,
    kind: Option<&'a str>,
    #[serde(deserialize_with = "object")]
    source: Source<'a>,
    result: Option<&'a str>,
    bytes_up: Option<u64>,
    bytes_down: Option<u64>,
    duration: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Matched<'a> {
    action: &'a str,
    reason: &'a str,
    rule: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Source<'a> {
    kind: &'a str,
    repository: Option<String>,
    worktree: Option<String>,
    #[serde(default)]
    environment: String,
    agent: Option<&'a str>,
    process: Option<&'a str>,
    #[serde(
        default,
        deserialize_with = "optional_object",
        skip_serializing_if = "Option::is_none"
    )]
    direct: Option<Direct>,
}

/// What is known of a program that connected around the core (src/network/direct.js).
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Direct {
    #[serde(default)]
    parents: Vec<String>,
    command: Option<String>,
    same_as: Option<String>,
}

impl Direct {
    fn sanitize(mut self) -> Option<Self> {
        self.parents.truncate(3);
        self.parents.retain(|s| process_name(s));
        self.command = self.command.filter(|s| text(s, 1000));
        self.same_as = self.same_as.filter(|s| host_name(s));
        if let Some(host) = &mut self.same_as {
            host.make_ascii_lowercase();
        }
        (!self.parents.is_empty() || self.command.is_some() || self.same_as.is_some())
            .then_some(self)
    }
}

fn process_name(value: &str) -> bool {
    text(value, 100) && !value.contains(['/', '\\'])
}

fn text(value: &str, max: usize) -> bool {
    !value.is_empty() && js_len(value) <= max && !value.bytes().any(|b| b.is_ascii_control())
}

fn label(value: &str, max: usize, extra: &[u8]) -> bool {
    value.len() <= max
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || extra.contains(&b))
}

fn code(value: &str) -> bool {
    label(value, 64, b"-")
}

fn action(value: &str) -> bool {
    matches!(value, "allow" | "deny")
}

fn host_name(value: &str) -> bool {
    if value.is_empty() || value.len() > 253 {
        return false;
    }
    value
        .bytes()
        .all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'.'))
        || value
            .strip_suffix('.')
            .unwrap_or(value)
            .split('.')
            .all(|part| {
                (1..=64).contains(&part.len())
                    && !part.starts_with('-')
                    && !part.ends_with('-')
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
}

// Mirror historyRecord in src/network/history.js, including the distinction between
// invalid required fields (drop the row) and invalid optional fields (drop that field).
impl Record<'_> {
    fn sanitize(mut self) -> Option<Self> {
        let src = &mut self.source;
        if self.id > MAX_SAFE
            || self.time > MAX_SAFE
            || !matches!(src.kind, "workload" | "unknown" | "app")
            || !matches!(
                self.outcome,
                "ok" | "closed" | "rejected" | "error" | "handoff"
            )
            || !action(self.action)
            || !label(self.protocol, 32, b"+.-")
        {
            return None;
        }
        match (&mut self.host, self.port) {
            (None, None)
                if self.handoff == Some("app")
                    || (self.path == "core-bypass" && self.protocol == "udp") => {}
            (Some(host), Some(1..)) if host_name(host) => host.make_ascii_lowercase(),
            _ => return None,
        }
        if !code(self.path) {
            self.path = "unknown";
        }
        if !code(self.reason) {
            self.reason = "unknown";
        }
        self.rule = self.rule.filter(|s| text(s, 128));
        self.mode = self.mode.filter(|s| code(s));
        self.matched = self.matched.filter(|m| action(m.action) && code(m.reason));
        if let Some(m) = &mut self.matched {
            m.rule = m.rule.take().filter(|s| text(s, 128));
        }
        self.via = self.via.filter(|s| *s == "upstream-proxy");
        self.handoff = self.handoff.filter(|s| matches!(*s, "browser" | "app"));
        self.prompt = self.prompt.filter(|s| *s == "unavailable");
        self.kind = self
            .kind
            .filter(|s| (1..=32).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphabetic()));
        src.repository = src
            .repository
            .take()
            .filter(|s| src.kind == "workload" && text(s, 4096));
        src.worktree = src
            .worktree
            .take()
            .filter(|s| src.kind == "workload" && text(s, 4096));
        if !matches!(src.environment.as_str(), "windows" | "macos" | "linux")
            && !matches!(src.environment.split_once(':'), Some(("wsl"|"ssh", s)) if text(s,200))
        {
            src.environment = "unknown".to_owned();
        }
        src.agent = src.agent.filter(|s| code(s));
        src.process = src.process.filter(|s| process_name(s));
        src.direct = src
            .direct
            .take()
            .filter(|_| self.path == "core-bypass")
            .and_then(Direct::sanitize);
        self.result = self.result.filter(|s| {
            (1..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        });
        for n in [&mut self.bytes_up, &mut self.bytes_down, &mut self.duration] {
            *n = n.filter(|v| *v <= MAX_SAFE);
        }
        Some(self)
    }
}

fn unpack(file: &Path) -> Result<String, String> {
    let reader = File::open(file).map_err(|_| INVALID)?;
    let mut content = String::new();
    MultiGzDecoder::new(reader)
        .take(MAX_UNPACKED + 1)
        .read_to_string(&mut content)
        .map_err(|_| INVALID)?;
    if content.len() as u64 > MAX_UNPACKED {
        return Err(INVALID.into());
    }
    Ok(content)
}

fn records(content: &str) -> Result<Vec<Record<'_>>, String> {
    let mut rows = Vec::with_capacity((content.len() / 512).min(20_000));
    for line in content.lines().filter(|line| !line.trim().is_empty()) {
        if !line.trim_start().starts_with('{') {
            return Err(INVALID.into());
        }
        let record: Record = serde_json::from_str(line).map_err(|_| INVALID)?;
        if let Some(row) = record.sanitize() {
            rows.push(row);
            // The app rotates every 10,000 rows, or at most twice that after a failed write.
            if rows.len() > 20_000 {
                return Err(INVALID.into());
            }
        }
    }
    // The normal file has increasing IDs. For a recovered file keep the last
    // occurrence of each ID, even when an earlier one has a later timestamp.
    if rows.windows(2).any(|pair| pair[0].id >= pair[1].id) {
        rows.reverse();
        rows.sort_by_key(|row| row.id);
        rows.dedup_by_key(|row| row.id);
    }
    rows.sort_unstable_by_key(|row| (row.time, row.id));
    Ok(rows)
}

fn loopback(host: &str) -> bool {
    normalize_host(host).is_some_and(|name| {
        name == "localhost"
            || name.ends_with(".localhost")
            || name
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.to_canonical().is_loopback())
    })
}

struct Entry {
    number: usize,
    unknown: bool,
    count: usize,
    up: Option<u64>,
    item: Value,
}

#[derive(Default)]
struct Hosts {
    last: usize,
    found: HashMap<String, Entry>,
}

impl Hosts {
    fn add(&mut self, row: Record<'_>) -> Result<(), String> {
        let Some(host) = row.host else { return Ok(()) };
        if !matches!(row.path, "core-local" | "core-bypass" | "electron-tabs")
            || row.source.kind == "app"
            || matches!(
                row.result,
                Some("token_missing" | "token_invalid" | "auth_challenge")
            )
        {
            return Ok(());
        }
        let mut count = 1;
        let mut up = row.bytes_up;
        if let Some(old) = self.found.get_mut(&host) {
            count += old.count;
            if let Some(previous) = old.up {
                let sum = previous + up.unwrap_or(0);
                if sum > MAX_SAFE {
                    return Err(INVALID.into());
                }
                up = Some(sum);
            }
            // The first known tab supersedes an unattributed source, keeping its totals.
            if !old.unknown || row.source.kind != "workload" {
                old.count = count;
                old.up = up;
                return Ok(());
            }
        } else if self.found.len() >= MAX_HOSTS || loopback(&host) {
            return Ok(());
        }
        self.last += 1;
        let item = json!({
            "number":self.last,"time":row.time,"path":row.path,"protocol":row.protocol,
            "host":host,"port":row.port,"source":row.source,"reason":row.reason,
            "matched":row.matched,"unresolved":row.unresolved,
        });
        self.found.insert(
            host,
            Entry {
                number: self.last,
                unknown: row.source.kind == "unknown",
                count,
                up,
                item,
            },
        );
        Ok(())
    }

    fn finish(self) -> Value {
        let mut entries: Vec<_> = self.found.into_values().collect();
        entries.sort_unstable_by_key(|entry| std::cmp::Reverse(entry.number));
        let items: Vec<_> = entries
            .into_iter()
            .map(|mut entry| {
                entry.item["count"] = json!(entry.count);
                entry.item["up"] = json!(entry.up);
                entry.item
            })
            .collect();
        let mut result = json!({"last":self.last, "total":items.len()});
        result["items"] = Value::Array(items);
        result
    }
}

/// The app selects archives from its rotation index. Read one at a time, oldest first.
pub fn analyze(request: &Value) -> Result<Value, String> {
    let files = request["files"].as_array().ok_or(INVALID)?;
    let since = request["since"].as_i64().ok_or(INVALID)?;
    let until = match &request["until"] {
        Value::Null => i64::MAX,
        n => n.as_i64().ok_or(INVALID)?,
    };
    let history = match request["op"].as_str() {
        Some("history") if files.len() == 1 => true,
        Some("hosts") => false,
        _ => return Err(INVALID.into()),
    };
    let mut hosts = Hosts::default();
    for file in files {
        let path = Path::new(file.as_str().ok_or(INVALID)?);
        if !path.is_absolute() || !path.to_string_lossy().ends_with(".jsonl.gz") {
            return Err(INVALID.into());
        }
        let content = unpack(path)?;
        let rows = records(&content)?
            .into_iter()
            .filter(|r| (since..=until).contains(&(r.time as i64)));
        if history {
            return Ok(Value::Array(rows.map(|row| json!(row)).collect()));
        }
        for row in rows {
            hosts.add(row)?;
        }
    }
    Ok(hosts.finish())
}
