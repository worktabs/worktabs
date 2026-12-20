//! The core's state: scopes, open connections, and the event stream to the app.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc::Sender;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

use crate::auth::{Token, valid_token};
use crate::protocol::{CAPABILITIES, Envelope, Request, VERSION, reply_err, reply_ok};

/// What a connection needs to know about the scope it came in on. Owned and cloned into each
/// connection task, so closing a scope never pulls state out from under a live tunnel.
#[derive(Clone)]
pub struct ScopeInfo {
    pub name: String,
    pub token: String,
    pub upstream: Option<crate::net::Upstream>,
}

struct ScopeEntry {
    port: u16,
    token: String,
    accept: JoinHandle<()>,
}

/// Connections open at once, across scopes. Past this a new one is closed at once, so a flood
/// cannot use up the core's sockets or memory.
pub const MAX_CONNECTIONS: usize = 1024;
/// Connections of one scope that have not shown its token yet. Any local user can reach a
/// loopback port, so this keeps one who found a scope's port from holding the core's resources
/// with connections that never authenticate; the other scopes keep working.
pub const MAX_UNAUTHENTICATED: usize = 64;
/// Lines waiting for the app. Events past this are dropped and counted in `stats`, so a busy or
/// stalled app cannot make the core's memory grow without bound. Replies wait instead.
pub const OUT_QUEUE: usize = 4096;

/// The slot a connection holds until it shows its scope's token.
pub type Unauthenticated = Option<OwnedSemaphorePermit>;

/// Byte counters of one open connection, read by the stats tick while the relay writes them.
#[derive(Default)]
pub struct Live {
    pub up: AtomicU64,
    pub down: AtomicU64,
}

pub struct Core {
    out: Sender<Value>,
    dropped: AtomicU64,
    connections: Arc<Semaphore>,
    scopes: Mutex<HashMap<String, ScopeEntry>>,
    next_conn: AtomicU64,
    active: Mutex<HashMap<u64, Arc<Live>>>,
}

/// Why a scope could not be opened: a stable code for the app and a message for its log.
type Refusal = (&'static str, String);

impl Core {
    pub fn new(out: Sender<Value>) -> Arc<Self> {
        let core = Arc::new(Core {
            out,
            dropped: AtomicU64::new(0),
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            scopes: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        });
        tokio::spawn(stats_loop(Arc::downgrade(&core)));
        core
    }

    pub fn emit(&self, event: Value) {
        // A full queue drops the event (counted); a closed one means the app has gone and the
        // process is about to exit anyway.
        if self.out.try_send(event).is_err() {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Handles one request line and returns the reply line.
    pub async fn handle_line(self: &Arc<Self>, line: &str) -> Value {
        let envelope: Envelope = match serde_json::from_str(line) {
            Ok(e) => e,
            Err(e) => {
                return reply_err(&Value::Null, "bad-request", &format!("bad request: {e}"));
            }
        };
        let id = envelope.id;
        let request: Request = match serde_json::from_value(envelope.request) {
            Ok(r) => r,
            Err(e) => return reply_err(&id, "bad-request", &format!("bad request: {e}")),
        };
        match request {
            Request::Hello => reply_ok(
                &id,
                json!({ "version": VERSION, "capabilities": CAPABILITIES }),
            ),
            Request::OpenScope {
                scope,
                token,
                port,
                upstream,
            } => match self.open_scope(scope, token, port, upstream).await {
                Ok(port) => reply_ok(&id, json!({ "port": port })),
                Err((code, message)) => reply_err(&id, code, &message),
            },
            Request::CloseScope { scope } => {
                if let Some(entry) = self.scopes.lock().unwrap().remove(&scope) {
                    entry.accept.abort();
                }
                reply_ok(&id, json!({}))
            }
        }
    }

    async fn open_scope(
        self: &Arc<Self>,
        name: String,
        token: String,
        port: Option<u16>,
        upstream: Option<String>,
    ) -> Result<u16, Refusal> {
        if name.is_empty() {
            return Err(("bad-request", "scope is empty".into()));
        }
        if !valid_token(&token) {
            return Err((
                "bad-token",
                "the token must be 32 to 128 URL-safe characters".into(),
            ));
        }
        if let Some(entry) = self.scopes.lock().unwrap().get(&name) {
            return same_scope(entry, &token, port);
        }
        let upstream = upstream
            .map(|u| parse_upstream(&u))
            .transpose()
            .map_err(|e| ("bad-upstream", e))?;
        // Loopback only: the listener must never be an open proxy for the network. A given port
        // is taken without SO_REUSEADDR on Windows (tokio sets it only on Unix, where it merely
        // lets a listener reuse a port with connections in TIME_WAIT); on Windows it would let
        // another process share the port.
        let listener = TcpListener::bind(("127.0.0.1", port.unwrap_or(0)))
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AddrInUse | std::io::ErrorKind::PermissionDenied
                    if port.is_some() =>
                {
                    (
                        "port-in-use",
                        format!("port {} is taken: {e}", port.unwrap()),
                    )
                }
                _ => ("listen-failed", format!("listen failed: {e}")),
            })?;
        let bound = listener
            .local_addr()
            .map_err(|e| ("listen-failed", e.to_string()))?;
        let info = ScopeInfo {
            name: name.clone(),
            token: token.clone(),
            upstream,
        };
        let core = Arc::clone(self);
        let waiting = Arc::new(Semaphore::new(MAX_UNAUTHENTICATED));
        let accept = tokio::spawn(async move {
            loop {
                match listener.accept().await {
                    Ok((sock, peer)) => {
                        // Over a limit the socket is dropped (closed) with no task and no event.
                        let (Ok(slot), Ok(unauthenticated)) = (
                            Arc::clone(&core.connections).try_acquire_owned(),
                            Arc::clone(&waiting).try_acquire_owned(),
                        ) else {
                            continue;
                        };
                        let core = Arc::clone(&core);
                        let info = info.clone();
                        tokio::spawn(async move {
                            let _slot = slot;
                            crate::proxy::handle(core, info, sock, peer, Some(unauthenticated))
                                .await
                        });
                    }
                    // Out of file handles and the like: back off a little instead of spinning
                    // on an error that will repeat at once.
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
        });
        let mut scopes = self.scopes.lock().unwrap();
        if let Some(entry) = scopes.get(&name) {
            // Lost a race with a concurrent open of the same scope; keep the first.
            accept.abort();
            return same_scope(entry, &token, port);
        }
        scopes.insert(
            name,
            ScopeEntry {
                port: bound.port(),
                token,
                accept,
            },
        );
        Ok(bound.port())
    }

    pub fn begin(&self) -> (u64, Arc<Live>) {
        let id = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let live = Arc::new(Live::default());
        self.active.lock().unwrap().insert(id, Arc::clone(&live));
        (id, live)
    }

    pub fn end(&self, id: u64) {
        self.active.lock().unwrap().remove(&id);
    }
}

/// Opening a scope that is already open returns its listener when it is the same request: the
/// app may retry after a lost reply. Another token or port is a mistake the app must hear of.
fn same_scope(entry: &ScopeEntry, token: &str, port: Option<u16>) -> Result<u16, Refusal> {
    if Token::check(&entry.token, Some(token)) == Token::Valid
        && port.is_none_or(|p| p == entry.port)
    {
        Ok(entry.port)
    } else {
        Err((
            "scope-conflict",
            "the scope is open with another token or port".into(),
        ))
    }
}

/// Reports the running byte counts once a second while anything is open, so a view can show
/// rates for long downloads before they finish.
async fn stats_loop(core: std::sync::Weak<Core>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    loop {
        tick.tick().await;
        let Some(core) = core.upgrade() else { return };
        let conns: Vec<Value> = core
            .active
            .lock()
            .unwrap()
            .iter()
            .map(|(id, l)| {
                json!({ "conn": id, "up": l.up.load(Ordering::Relaxed), "down": l.down.load(Ordering::Relaxed) })
            })
            .collect();
        if !conns.is_empty() {
            let dropped = core.dropped.load(Ordering::Relaxed);
            core.emit(json!({ "event": "stats", "conns": conns, "dropped": dropped }));
        }
    }
}

fn parse_upstream(text: &str) -> Result<crate::net::Upstream, String> {
    let url = url::Url::parse(text).map_err(|e| format!("bad upstream: {e}"))?;
    if url.scheme() != "http" {
        return Err("upstream must be an http:// proxy".into());
    }
    let host = url.host_str().ok_or("upstream has no host")?;
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let auth = (!url.username().is_empty() || url.password().is_some()).then(|| {
        let mut login = crate::net::percent_decode(url.username());
        login.push(b':');
        login.extend(crate::net::percent_decode(url.password().unwrap_or("")));
        format!("Basic {}", crate::net::base64_encode(&login))
    });
    Ok(crate::net::Upstream {
        host,
        port: url.port_or_known_default().unwrap_or(80),
        auth,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upstream_must_be_http() {
        let plain = parse_upstream("http://127.0.0.1:3128").unwrap();
        assert_eq!(
            (plain.host.as_str(), plain.port, plain.auth),
            ("127.0.0.1", 3128, None)
        );
        assert_eq!(parse_upstream("http://[::1]:8080").unwrap().host, "::1");
        let login = parse_upstream("http://us%40er:p%3Ass@proxy:8080").unwrap();
        // base64("us@er:p:ss")
        assert_eq!(login.auth.as_deref(), Some("Basic dXNAZXI6cDpzcw=="));
        assert!(parse_upstream("socks5://127.0.0.1:1080").is_err());
    }

    #[tokio::test]
    async fn reopening_needs_the_same_token_and_port() {
        let (tx, _rx) = tokio::sync::mpsc::channel(OUT_QUEUE);
        let core = Core::new(tx);
        let token = "t".repeat(32);
        let open = |token: &str, port: Option<u16>| {
            serde_json::json!({ "id": 1, "op": "openScope", "scope": "a", "token": token, "port": port })
                .to_string()
        };
        let first = core.handle_line(&open(&token, None)).await;
        let port = first["port"].as_u64().unwrap() as u16;
        let again = core.handle_line(&open(&token, Some(port))).await;
        assert_eq!(again["port"], port);
        let other = core.handle_line(&open(&"u".repeat(32), None)).await;
        assert_eq!(other["code"], "scope-conflict");
        let short = core
            .handle_line(r#"{"id":2,"op":"openScope","scope":"b","token":"x"}"#)
            .await;
        assert_eq!(short["code"], "bad-token");
    }
}
