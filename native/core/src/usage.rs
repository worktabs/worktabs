//! Read a bounded local log chunk. Send only usage metadata to the app. For lines
//! that need the app's tool-path rules, return byte ranges instead of tool inputs.
//! The provider readers own the cursor state, turn transitions and deduplication.
use crate::json::{object, optional_object};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const CHUNK: u64 = 8 * 1024 * 1024;
const MAX_EVENTS: usize = 16_384;

// The fields below are the allowlist for worker replies. Anything the provider
// must inspect itself travels as a byte range, including malformed records.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Claude {
    r#type: String,
    timestamp: Option<String>,
    cwd: Option<String>,
    git_branch: Option<String>,
    request_id: Option<String>,
    is_sidechain: Option<bool>,
    #[serde(deserialize_with = "object")]
    message: Message,
}

#[derive(Deserialize, Serialize)]
struct Message {
    id: Option<String>,
    model: Option<String>,
    stop_reason: Option<String>,
    #[serde(deserialize_with = "object")]
    usage: ClaudeUsage,
    #[serde(skip_serializing)]
    content: Option<Vec<Block>>,
}

#[derive(Deserialize)]
struct Block {
    r#type: String,
}

#[derive(Deserialize, Serialize)]
struct ClaudeUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Codex<T> {
    r#type: String,
    timestamp: Option<String>,
    #[serde(
        deserialize_with = "object",
        bound(deserialize = "T: Deserialize<'de>")
    )]
    payload: T,
}

#[derive(Deserialize, Serialize)]
struct Session {
    cwd: Option<String>,
    #[serde(default, deserialize_with = "object")]
    git: Git,
}

#[derive(Default, Deserialize, Serialize)]
struct Git {
    branch: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Context {
    cwd: Option<String>,
    model: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Event {
    r#type: String,
    #[serde(
        default,
        deserialize_with = "optional_object",
        skip_serializing_if = "Option::is_none"
    )]
    info: Option<TokenInfo>,
}

#[derive(Deserialize, Serialize)]
struct TokenInfo {
    #[serde(default, deserialize_with = "object")]
    total_token_usage: Total,
    #[serde(deserialize_with = "object")]
    last_token_usage: CodexUsage,
}

#[derive(Default, Deserialize, Serialize)]
struct Total {
    total_tokens: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct CodexUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    cache_write_input_tokens: Option<u64>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum Record {
    Claude(Claude),
    Session(Codex<Session>),
    Context(Codex<Context>),
    Event(Codex<Event>),
    Range([usize; 2]),
}

fn claude(line: &str) -> Option<Record> {
    if !line.contains("\"usage\"") || !line.contains("\"assistant\"") {
        return None;
    }
    let mut row: Claude = serde_json::from_str(line).ok()?;
    let blocks = row.message.content.take().unwrap_or_default();
    if row.r#type != "assistant" || blocks.iter().any(|block| block.r#type == "tool_use") {
        return None;
    }
    Some(Record::Claude(row))
}

fn codex(line: &str, marker: &str) -> Option<Record> {
    // The marker is only a hint. A quoted word in a tool's output must never
    // select the fields that can leave the worker.
    match marker {
        "session_meta" => {
            let row: Codex<Session> = serde_json::from_str(line).ok()?;
            (row.r#type == "session_meta").then_some(Record::Session(row))
        }
        "turn_context" => {
            let row: Codex<Context> = serde_json::from_str(line).ok()?;
            (row.r#type == "turn_context").then_some(Record::Context(row))
        }
        "user_message" | "task_complete" | "turn_aborted" | "token_count" => {
            let row: Codex<Event> = serde_json::from_str(line).ok()?;
            if row.r#type != "event_msg" {
                return None;
            }
            match (row.payload.r#type.as_str(), &row.payload.info) {
                ("token_count", Some(_))
                | ("user_message" | "task_complete" | "turn_aborted", None) => {
                    Some(Record::Event(row))
                }
                _ => None,
            }
        }
        _ => None,
    }
}

#[derive(Serialize)]
#[serde(untagged)]
enum Scan {
    Dense {
        dense: bool,
    },
    Chunk {
        bytes: usize,
        records: Vec<Record>,
        #[serde(skip_serializing_if = "Option::is_none")]
        checksum: Option<u32>,
    },
}

#[derive(Default)]
struct Projection {
    bytes: usize,
    records: Vec<Record>,
    has_ranges: bool,
}

impl Projection {
    // Resume at the last newline. A sample can end inside a UTF-8 character.
    fn extend(
        &mut self,
        kind: &str,
        bytes: &[u8],
        on_range: &mut dyn FnMut() -> std::io::Result<()>,
    ) -> Result<(), String> {
        let tail = &bytes[self.bytes..];
        let Some(last) = tail.iter().rposition(|b| *b == b'\n') else {
            return Ok(());
        };
        let text = simdutf8::basic::from_utf8(&tail[..=last]).map_err(|_| "invalid encoding")?;
        for line in text.split_inclusive('\n') {
            let start = self.bytes;
            self.bytes += line.len();
            // Scan large tool outputs once instead of searching separately for every event type.
            let mut words = line.split('"').skip(1);
            let marker = if kind == "claude" {
                words.find(|word| matches!(*word, "human" | "usage"))
            } else {
                words.find(|word| {
                    matches!(
                        *word,
                        "turn_context"
                            | "session_meta"
                            | "function_call"
                            | "custom_tool_call"
                            | "local_shell_call"
                            | "user_message"
                            | "task_complete"
                            | "turn_aborted"
                            | "token_count"
                    )
                })
            };
            let Some(marker) = marker else { continue };
            if self.records.len() >= MAX_EVENTS {
                return Err("too many events".into());
            }
            let record = if !line.trim_start().starts_with('{') {
                None
            } else if kind == "claude" {
                claude(line)
            } else {
                codex(line, marker)
            };
            if record.is_none() && !self.has_ranges {
                on_range().map_err(|_| "notification failed")?;
                self.has_ranges = true;
            }
            self.records
                .push(record.unwrap_or(Record::Range([start, self.bytes - 1])));
        }
        Ok(())
    }

    fn finish(self, bytes: &[u8]) -> Result<Scan, String> {
        if self.bytes == 0 {
            return Err("no complete lines".into());
        }
        let checksum = self.has_ranges.then(|| {
            let mut checksum = flate2::Crc::new();
            checksum.update(&bytes[..self.bytes]);
            checksum.sum()
        });
        Ok(Scan::Chunk {
            bytes: self.bytes,
            records: self.records,
            checksum,
        })
    }
}

/// One per analysis worker. Requests are serial and the worker exits when idle.
#[derive(Default)]
pub struct Reader {
    buffer: Vec<u8>,
}

impl Reader {
    pub fn analyze(
        &mut self,
        request: &Value,
        on_range: &mut dyn FnMut() -> std::io::Result<()>,
    ) -> Result<impl Serialize + use<>, String> {
        let kind = request["kind"].as_str().ok_or("missing provider")?;
        if !matches!(kind, "claude" | "codex") {
            return Err("unsupported provider".into());
        }
        let start = request["start"].as_u64().ok_or("missing start")?;
        let end = request["end"].as_u64().ok_or("missing end")?;
        if end <= start || end - start > CHUNK {
            return Err("invalid range".into());
        }
        let path = Path::new(request["file"].as_str().ok_or("missing file")?);
        if !path.is_absolute()
            || path.extension().is_none_or(|s| s != "jsonl")
            || !fs::symlink_metadata(path).is_ok_and(|s| s.is_file())
        {
            return Err("unsupported file".into());
        }
        let mut file = File::open(path).map_err(|_| "open failed")?;
        if !file.metadata().is_ok_and(|s| s.is_file() && s.len() >= end) {
            return Err("short file".into());
        }
        file.seek(SeekFrom::Start(start))
            .map_err(|_| "seek failed")?;
        let len = (end - start) as usize;
        // Dense chunks return after the sample. Avoid allocating the rest for them.
        let sample = len.min(128 * 1024);
        self.ensure_capacity(sample);
        file.read_exact(&mut self.buffer[..sample])
            .map_err(|_| "read failed")?;
        if self.buffer[..sample]
            .iter()
            .filter(|&&b| b == b'\n')
            .take(32)
            .count()
            == 32
        {
            return Ok(Scan::Dense { dense: true });
        }
        let mut projection = Projection::default();
        projection.extend(kind, &self.buffer[..sample], on_range)?;
        self.ensure_capacity(len);
        let bytes = &mut self.buffer[..len];
        file.read_exact(&mut bytes[sample..])
            .map_err(|_| "read failed")?;
        projection.extend(kind, bytes, on_range)?;
        projection.finish(bytes)
    }

    fn ensure_capacity(&mut self, len: usize) {
        if len > self.buffer.len() {
            self.buffer.reserve_exact(len - self.buffer.len());
            self.buffer.resize(len, 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project(kind: &str, bytes: &[u8]) -> Result<Scan, String> {
        let mut projection = Projection::default();
        projection.extend(kind, bytes, &mut || Ok(()))?;
        projection.finish(bytes)
    }

    #[test]
    fn only_complete_lines_advance_the_cursor() {
        let event =
            json!({"type":"event_msg","payload":{"type":"user_message","message":"private"}});
        let line = format!("{event}\n");
        let input = format!("{line}{event}");
        let result = json!(project("codex", input.as_bytes()).unwrap());
        assert_eq!(result["bytes"], line.len());
        assert_eq!(result["records"][0]["payload"]["type"], "user_message");
        assert!(!result.to_string().contains("private"));
        assert!(project("codex", b"missing newline").is_err());
        assert!(project("claude", b"\xff\n").is_err());
    }

    #[test]
    fn tool_input_and_human_prompts_are_only_byte_ranges() {
        let tool = json!({"type":"assistant","message":{"usage":{},"content":[{"type":"tool_use","input":{"path":"/private"}}]}});
        let prompt =
            json!({"type":"user","origin":{"kind":"human"},"message":{"content":"private"}});
        let input = format!("{tool}\n{prompt}\n");
        let result = json!(project("claude", input.as_bytes()).unwrap());
        let n = tool.to_string().len();
        assert_eq!(result["records"], json!([[0, n], [n + 1, input.len() - 1]]));
        assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn projects_only_usage_fields_from_text_blocks_and_context() {
        let row = json!({
            "type":"assistant", "gitBranch":"main", "requestId":"req", "isSidechain":true,
            "message":{"id":"reply","model":"m","content":[{"type":"text","text":"private"}],
                "usage":{"input_tokens":7,"cache_creation_input_tokens":2,"extra":"private"}}
        });
        let input = format!("{row}\n");
        let result = json!(project("claude", input.as_bytes()).unwrap());
        let record = &result["records"][0];
        assert_eq!(record["requestId"], "req");
        assert_eq!(record["gitBranch"], "main");
        assert_eq!(record["isSidechain"], true);
        assert_eq!(record["message"]["usage"]["cache_creation_input_tokens"], 2);
        assert!(record["message"].get("content").is_none());
        assert!(!result.to_string().contains("private"));

        let session = json!({"type":"session_meta","payload":{
            "cwd":"work", "git":{"branch":"main","origin":"private"}, "instructions":"private"
        }});
        let context = json!({"type":"turn_context","payload":{
            "model":"m", "cwd":"other", "git":{"branch":"private"}, "other":["private"]
        }});
        let input = format!("{session}\n{context}\n");
        let result = json!(project("codex", input.as_bytes()).unwrap());
        assert_eq!(result["records"][0]["payload"]["git"]["branch"], "main");
        assert_eq!(
            result["records"][1]["payload"],
            json!({"model":"m","cwd":"other"})
        );
        assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn malformed_and_misleading_records_stay_in_the_app() {
        for (kind, row) in [
            (
                "claude",
                json!({"type":"assistant","message":{"usage":[7,2,1,0]}}),
            ),
            (
                "claude",
                json!({"type":"assistant","message":["private","m",null,{"usage":{}},null]}),
            ),
            (
                "codex",
                json!({"type":"turn_context","payload":["private","model"]}),
            ),
            (
                "codex",
                json!({"type":"session_meta","payload":{"git":["private"]}}),
            ),
            (
                "codex",
                json!({"type":"event_msg","payload":{"type":"token_count",
                "info":{"last_token_usage":[7,2,1,0]}}}),
            ),
            (
                "codex",
                json!({"type":"response_item","payload":{"type":"function_call",
                "name":"turn_context","cwd":"private"}}),
            ),
        ] {
            let input = format!("{row}\n");
            let result = json!(project(kind, input.as_bytes()).unwrap());
            assert_eq!(result["records"], json!([[0, input.len() - 1]]));
            assert!(result["checksum"].is_number());
        }
    }

    #[test]
    fn rejects_bad_ranges_and_non_log_files() {
        let mut reader = Reader::default();
        let mut req = json!({"kind":"codex","file":"../Cargo.toml","start":0,"end":1});
        assert!(reader.analyze(&req, &mut || Ok(())).is_err());
        req["file"] = json!(std::env::current_dir().unwrap());
        assert!(reader.analyze(&req, &mut || Ok(())).is_err());
        req["end"] = json!(CHUNK + 1);
        assert!(matches!(reader.analyze(&req, &mut || Ok(())), Err(e) if e == "invalid range"));
        req["start"] = json!(CHUNK + 2);
        assert!(matches!(reader.analyze(&req, &mut || Ok(())), Err(e) if e == "invalid range"));
    }
}
