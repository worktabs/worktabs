//! Read-only file jobs run in a separate process. The proxy never accepts these operations.
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use worktabs_core::{history, protocol, usage};

fn handle(request: &Value) -> Value {
    let id = &request["id"];
    let result = match request["op"].as_str() {
        Some("hello") => {
            return protocol::reply_ok(
                id,
                json!({"version": protocol::VERSION, "capabilities": ["analysis-v1"]}),
            );
        }
        Some("history" | "hosts") => history::analyze(request),
        Some("usage") => usage::analyze(request),
        _ => return protocol::reply_err(id, "unknown-op", "unknown analysis request"),
    };
    // Do not echo parser errors. They can contain text from the file.
    match result {
        Ok(value) => {
            let mut reply = protocol::reply_ok(id, json!({}));
            reply["result"] = value;
            reply
        }
        Err(_) => protocol::reply_err(id, "unsupported", "use the application reader"),
    }
}

pub fn run() -> io::Result<()> {
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        serde_json::to_writer(&mut output, &handle(&request))?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
