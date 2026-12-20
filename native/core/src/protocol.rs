//! The line protocol between the app and the core.
//!
//! Requests carry an `id` that the reply repeats, so the app can have several in flight.
//! Events carry `event` instead and arrive in between replies. Both directions are versioned
//! by `hello` so an app can refuse a core it does not understand instead of guessing.

use serde::Deserialize;
use serde_json::{Value, json};

/// Bumped whenever a request, reply or event changes shape.
pub const VERSION: u32 = 1;

/// What this build can do, for the app's coverage report.
pub const CAPABILITIES: &[&str] = &["connect", "http", "socks5", "upstream", "token", "rebind"];

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Request {
    Hello,
    /// Opens a loopback listener for one launch of a worktree. The app makes the token and may
    /// name the port, so that after a restart the core listens where the running tabs already
    /// point, with the token they already have. `upstream` is the user's own proxy
    /// (`http://host:port`), which every connection of the scope is then chained through.
    OpenScope {
        scope: String,
        token: String,
        #[serde(default)]
        port: Option<u16>,
        #[serde(default)]
        upstream: Option<String>,
    },
    /// Stops accepting for a scope. Connections already open run to their own end.
    CloseScope {
        scope: String,
    },
}

#[derive(Debug, Deserialize)]
pub struct Envelope {
    pub id: Value,
    #[serde(flatten)]
    pub request: Value,
}

pub fn reply_ok(id: &Value, mut fields: Value) -> Value {
    let obj = fields.as_object_mut().expect("reply fields are an object");
    obj.insert("id".into(), id.clone());
    obj.insert("ok".into(), Value::Bool(true));
    fields
}

/// A refusal with a stable `code` the app can act on (`port-in-use` means "open it on another
/// port"), and a message for the log.
pub fn reply_err(id: &Value, code: &str, error: &str) -> Value {
    json!({ "id": id, "ok": false, "code": code, "error": error })
}
