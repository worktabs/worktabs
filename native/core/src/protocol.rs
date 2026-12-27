//! The line protocol between the app and the core.
//!
//! Requests carry an `id` that the reply repeats, so the app can have several in flight.
//! Events carry `event` instead and arrive in between replies. Both directions are versioned
//! by `hello` so an app can refuse a core it does not understand instead of guessing.

use std::net::Ipv4Addr;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::policy::{LocalService, Source};

/// Bumped whenever a request, reply or event changes shape.
pub const VERSION: u32 = 4;

/// What this build can do, for the app's coverage report.
pub const CAPABILITIES: &[&str] = &[
    "connect",
    "http",
    "socks5",
    "upstream",
    "token",
    "rebind",
    "policy",
    "approvals",
    "query",
];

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
        /// The loopback address to listen on, 127.0.0.1 unless given. The app picks one that
        /// Codex's sandbox keeps blocked for commands it runs with networking off.
        #[serde(default)]
        address: Option<Ipv4Addr>,
        #[serde(default)]
        upstream: Option<String>,
        /// Who the scope's connections come from. Its launch is the scope itself, so an
        /// approval never outlives the launch. Without it the connections are unknown: they get
        /// the app's rules and are never asked about.
        #[serde(default)]
        source: Option<Source>,
        /// Whether the scope's path can enforce (docs/outbound.md#coverage). A scope that
        /// cannot records what the rules decide and blocks nothing, so it never asks either.
        #[serde(default)]
        enforce: bool,
        /// The exact endpoints the launch needs to work, allowed in every mode.
        #[serde(default, rename = "localServices")]
        local_services: Vec<LocalService>,
    },
    /// Stops accepting for a scope. Connections already open run to their own end; its
    /// approvals and the questions it is waiting on end now.
    CloseScope {
        scope: String,
    },
    /// The process a scope was opened for (its code-server), so that the core reports the
    /// connections it and the processes it starts make around the core (`bypassOpened`,
    /// `bypassEnded`, and `bypassWatch` when they cannot be read).
    Watch {
        scope: String,
        pid: u32,
    },
    /// The rules the app applies: the text of the rules file it trusts, or null when it has no
    /// policy it may apply (everything but local services is then denied). The machine's own
    /// addresses come with them, since they count as internal.
    SetRules {
        rules: Option<String>,
        #[serde(default, rename = "hostAddresses")]
        host_addresses: Vec<String>,
    },
    /// The user's answer to a `pending` event: `allowOnce` or `deny`. Only the app writes to
    /// the core's input, so no workload can answer for the user.
    Answer {
        pending: String,
        answer: String,
    },
    /// Decides without connecting, for callers that connect by themselves (#468): a
    /// `connection` (`request` as the app writes one), a `handoff` to another app (`source`),
    /// or the `coverage` of a launch (`mode` and `capabilities`). Approvals are neither used
    /// nor consumed.
    Query {
        kind: String,
        #[serde(default)]
        request: Value,
        #[serde(default)]
        source: Option<Source>,
        #[serde(default)]
        mode: Value,
        #[serde(default)]
        capabilities: Value,
        #[serde(default, rename = "localServices")]
        local_services: Vec<LocalService>,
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
