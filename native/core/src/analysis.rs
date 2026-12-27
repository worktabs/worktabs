//! Read-only file jobs run in a separate process. The proxy never accepts these operations.
use serde::Serialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use worktabs_core::{history, protocol, usage};

#[derive(Serialize)]
struct Reply<'a, T> {
    id: &'a Value,
    ok: bool,
    result: T,
}

// Parser errors may contain log text.
fn reply<T: Serialize>(
    output: &mut impl Write,
    id: &Value,
    result: Result<T, String>,
) -> serde_json::Result<()> {
    match result {
        Ok(result) => serde_json::to_writer(
            output,
            &Reply {
                id,
                ok: true,
                result,
            },
        ),
        Err(_) => serde_json::to_writer(
            output,
            &protocol::reply_err(id, "unsupported", "use the application reader"),
        ),
    }
}

pub fn run() -> io::Result<()> {
    let mut logs = usage::Reader::default();
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let id = &request["id"];
        match request["op"].as_str() {
            Some("hello") => serde_json::to_writer(
                &mut output,
                &protocol::reply_ok(
                    id,
                    json!({"version": protocol::VERSION, "capabilities": ["analysis-v1"]}),
                ),
            ),
            Some("history" | "hosts") => reply(&mut output, id, history::analyze(&request)),
            Some("usage") => {
                let result = logs.analyze(&request, &mut || {
                    // Flush before the rest of the read so the app can overlap its own I/O.
                    writeln!(output, "{}", json!({"event": "usageRange", "id": id}))?;
                    output.flush()
                });
                reply(&mut output, id, result)
            }
            _ => serde_json::to_writer(
                &mut output,
                &protocol::reply_err(id, "unknown-op", "unknown analysis request"),
            ),
        }?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}
