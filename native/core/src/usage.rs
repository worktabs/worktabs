//! Read a bounded local log chunk. Send only usage metadata to the app. For lines
//! that need the app's tool-path rules, return byte ranges instead of tool inputs.
//! The provider readers own the cursor state, turn transitions and deduplication.
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const CHUNK: u64 = 8 * 1024 * 1024;
const MAX_EVENTS: usize = 16_384;

fn claude(row: &Value) -> Option<Value> {
    let msg = &row["message"];
    let usage = &msg["usage"];
    if row["type"] != "assistant" || !usage.is_object() {
        return None;
    }
    if msg["content"]
        .as_array()
        .is_some_and(|a| a.iter().any(|b| b["type"] == "tool_use"))
    {
        return None;
    }
    Some(json!({
        "type": "assistant", "timestamp": row["timestamp"].as_str(), "cwd": row["cwd"].as_str(),
        "gitBranch": row["gitBranch"].as_str(), "requestId": row["requestId"].as_str(),
        "isSidechain": row["isSidechain"].as_bool(),
        "message": {
            "id": msg["id"].as_str(), "model": msg["model"].as_str(),
            "stop_reason": msg["stop_reason"].as_str(),
            "usage": {
                "input_tokens": usage["input_tokens"].as_number(),
                "output_tokens": usage["output_tokens"].as_number(),
                "cache_read_input_tokens": usage["cache_read_input_tokens"].as_number(),
                "cache_creation_input_tokens": usage["cache_creation_input_tokens"].as_number()
            }
        }
    }))
}

fn codex(row: &Value) -> Option<Value> {
    let p = &row["payload"];
    if !p.is_object() {
        return None;
    }
    let payload = match row["type"].as_str()? {
        "session_meta" => {
            json!({"cwd":p["cwd"].as_str(),"git":{"branch":p["git"]["branch"].as_str()}})
        }
        "turn_context" => json!({"cwd":p["cwd"].as_str(),"model":p["model"].as_str()}),
        "event_msg" => match p["type"].as_str()? {
            "task_complete" | "turn_aborted" | "user_message" => json!({"type":p["type"]}),
            "token_count" => {
                let info = &p["info"];
                let last = &info["last_token_usage"];
                if !last.is_object() {
                    return None;
                }
                json!({"type":"token_count","info":{
                    "total_token_usage":{"total_tokens":info["total_token_usage"]["total_tokens"].as_number()},
                    "last_token_usage":{
                        "input_tokens":last["input_tokens"].as_number(),
                        "output_tokens":last["output_tokens"].as_number(),
                        "cached_input_tokens":last["cached_input_tokens"].as_number(),
                        "cache_write_input_tokens":last["cache_write_input_tokens"].as_number()
                    }
                }})
            }
            _ => return None,
        },
        _ => return None,
    };
    Some(json!({"type":row["type"], "timestamp":row["timestamp"].as_str(),"payload":payload}))
}

fn project(kind: &str, bytes: &[u8]) -> Result<Value, String> {
    let end = bytes
        .iter()
        .rposition(|b| *b == b'\n')
        .ok_or("no complete lines")?
        + 1;
    let text = std::str::from_utf8(&bytes[..end]).map_err(|_| "invalid encoding")?;
    let mut records = Vec::new();
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let start = offset;
        offset += line.len();
        // Scan large tool outputs once instead of searching separately for every event type.
        let mut words = line.split('"').skip(1);
        let relevant = if kind == "claude" {
            words.any(|word| matches!(word, "human" | "usage"))
        } else {
            words.any(|word| {
                matches!(
                    word,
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
        if !relevant {
            continue;
        }
        if records.len() >= MAX_EVENTS {
            return Err("too many events".into());
        }
        let event = serde_json::from_str::<Value>(line).ok().and_then(|row| {
            if !row["timestamp"].is_null() && !row["timestamp"].is_string() {
                return None;
            }
            if kind == "claude" {
                if !line.contains("\"usage\"")
                    || !line.contains("\"assistant\"")
                    || (!row["isSidechain"].is_null() && !row["isSidechain"].is_boolean())
                {
                    return None;
                }
                claude(&row)
            } else {
                codex(&row)
            }
        });
        records.push(event.unwrap_or_else(|| json!([start, offset - 1])));
    }
    let mut result = json!({"bytes":end});
    if records.iter().any(Value::is_array) {
        let mut checksum = flate2::Crc::new();
        checksum.update(&bytes[..end]);
        result["checksum"] = json!(checksum.sum());
    }
    result["records"] = Value::Array(records);
    Ok(result)
}

pub fn analyze(request: &Value) -> Result<Value, String> {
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
    let mut bytes = vec![0; (end - start) as usize];
    // Dense chunks cost more to send back as metadata than to process in the app.
    let sample = bytes.len().min(128 * 1024);
    file.read_exact(&mut bytes[..sample])
        .map_err(|_| "read failed")?;
    if bytes[..sample]
        .iter()
        .filter(|&&b| b == b'\n')
        .take(32)
        .count()
        == 32
    {
        return Ok(json!({"dense":true}));
    }
    file.read_exact(&mut bytes[sample..])
        .map_err(|_| "read failed")?;
    project(kind, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_complete_lines_advance_the_cursor() {
        let event =
            json!({"type":"event_msg","payload":{"type":"user_message","message":"private"}});
        let line = format!("{event}\n");
        let input = format!("{line}{event}");
        let result = project("codex", input.as_bytes()).unwrap();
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
        let result = project("claude", input.as_bytes()).unwrap();
        let n = tool.to_string().len();
        assert_eq!(result["records"], json!([[0, n], [n + 1, input.len() - 1]]));
        assert!(!result.to_string().contains("private"));
    }

    #[test]
    fn rejects_bad_ranges_and_non_log_files() {
        let mut req = json!({"kind":"codex","file":"../Cargo.toml","start":0,"end":1});
        assert!(analyze(&req).is_err());
        req["file"] = json!(std::env::current_dir().unwrap());
        assert!(analyze(&req).is_err());
        req["end"] = json!(CHUNK + 1);
        assert_eq!(analyze(&req).unwrap_err(), "invalid range");
        req["start"] = json!(CHUNK + 2);
        assert_eq!(analyze(&req).unwrap_err(), "invalid range");
    }
}
