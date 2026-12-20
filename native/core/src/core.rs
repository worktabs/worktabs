//! The core's state: scopes, rules, open connections, and the event stream to the app.

use std::collections::HashMap;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc::UnboundedSender;
use tokio::task::JoinHandle;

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

/// Byte counters of one open connection, read by the stats tick while the relay writes them.
#[derive(Default)]
pub struct Live {
    pub up: AtomicU64,
    pub down: AtomicU64,
}

pub struct Core {
    out: UnboundedSender<Value>,
    scopes: Mutex<HashMap<String, ScopeEntry>>,
    deny: RwLock<Vec<String>>,
    next_conn: AtomicU64,
    active: Mutex<HashMap<u64, Arc<Live>>>,
}

impl Core {
    pub fn new(out: UnboundedSender<Value>) -> Arc<Self> {
        let core = Arc::new(Core {
            out,
            scopes: Mutex::new(HashMap::new()),
            deny: RwLock::new(Vec::new()),
            next_conn: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        });
        tokio::spawn(stats_loop(Arc::downgrade(&core)));
        core
    }

    pub fn emit(&self, event: Value) {
        // A closed channel means the app has gone; the process is about to exit anyway.
        let _ = self.out.send(event);
    }

    /// Handles one request line and returns the reply line.
    pub async fn handle_line(self: &Arc<Self>, line: &str) -> Value {
        let envelope: Envelope = match serde_json::from_str(line) {
            Ok(e) => e,
            Err(e) => return reply_err(&Value::Null, &format!("bad request: {e}")),
        };
        let id = envelope.id;
        let request: Request = match serde_json::from_value(envelope.request) {
            Ok(r) => r,
            Err(e) => return reply_err(&id, &format!("bad request: {e}")),
        };
        match request {
            Request::Hello => reply_ok(
                &id,
                json!({ "version": VERSION, "capabilities": CAPABILITIES }),
            ),
            Request::OpenScope { scope, upstream } => {
                match self.open_scope(scope, upstream).await {
                    Ok((port, token)) => reply_ok(&id, json!({ "port": port, "token": token })),
                    Err(e) => reply_err(&id, &e),
                }
            }
            Request::CloseScope { scope } => {
                if let Some(entry) = self.scopes.lock().unwrap().remove(&scope) {
                    entry.accept.abort();
                }
                reply_ok(&id, json!({}))
            }
            Request::SetRules { deny } => {
                *self.deny.write().unwrap() = deny
                    .into_iter()
                    .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
                    .collect();
                reply_ok(&id, json!({}))
            }
        }
    }

    async fn open_scope(
        self: &Arc<Self>,
        name: String,
        upstream: Option<String>,
    ) -> Result<(u16, String), String> {
        if name.is_empty() {
            return Err("scope is empty".into());
        }
        if let Some(entry) = self.scopes.lock().unwrap().get(&name) {
            // Opening twice returns the same listener: the app may retry after a lost reply.
            return Ok((entry.port, entry.token.clone()));
        }
        let upstream = upstream.map(|u| parse_upstream(&u)).transpose()?;
        // Loopback only: the listener must never be an open proxy for the network.
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("listen failed: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = new_token();
        let info = ScopeInfo {
            name: name.clone(),
            token: token.clone(),
            upstream,
        };
        let core = Arc::clone(self);
        let accept = tokio::spawn(async move {
            loop {
                let Ok((sock, peer)) = listener.accept().await else {
                    continue;
                };
                let core = Arc::clone(&core);
                let info = info.clone();
                tokio::spawn(async move { crate::proxy::handle(core, info, sock, peer).await });
            }
        });
        let mut scopes = self.scopes.lock().unwrap();
        if let Some(entry) = scopes.get(&name) {
            // Lost a race with a concurrent open of the same scope; keep the first.
            accept.abort();
            return Ok((entry.port, entry.token.clone()));
        }
        scopes.insert(
            name,
            ScopeEntry {
                port,
                token: token.clone(),
                accept,
            },
        );
        Ok((port, token))
    }

    /// Placeholder rule check: a denied name matches itself and its subdomains. Addresses are
    /// matched as text. The real evaluator will judge resolved addresses too.
    pub fn denied(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        self.deny
            .read()
            .unwrap()
            .iter()
            .any(|d| host == *d || host.ends_with(&format!(".{d}")))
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

/// Reports the running byte counts once a second while anything is open, so the view can show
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
            core.emit(json!({ "event": "stats", "conns": conns }));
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

/// A 128-bit token for a scope's proxy URL.
///
/// Spike stand-in: RandomState is seeded from the OS once per process, and each hasher adds a
/// fresh counter. The real core should take its bytes straight from the OS (getrandom).
fn new_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let state = RandomState::new();
    let mut parts = [0u64; 2];
    for part in &mut parts {
        let mut h = state.build_hasher();
        h.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
        h.write_u128(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
        );
        *part = h.finish();
    }
    format!("{:016x}{:016x}", parts[0], parts[1])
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

    #[test]
    fn tokens_differ() {
        assert_ne!(new_token(), new_token());
        assert_eq!(new_token().len(), 32);
    }

    #[tokio::test]
    async fn deny_matches_subdomains_only_on_label_boundaries() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let core = Core::new(tx);
        core.handle_line(r#"{"id":1,"op":"setRules","deny":["Example.com."]}"#)
            .await;
        assert!(core.denied("example.com"));
        assert!(core.denied("api.example.com"));
        assert!(!core.denied("notexample.com"));
    }
}
