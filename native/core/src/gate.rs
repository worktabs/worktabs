//! The rules in the core (docs/outbound.md#the-core): the policy the app sends, the questions
//! the core waits on while the user decides, and closing open connections the rules now deny.

use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::core::{Core, Refusal, ScopeInfo};
use crate::policy::addresses::parse_ip;
use crate::policy::destinations::Destination;
use crate::policy::{
    Context, Decision, LocalService, Policy, Request, Source, Verdict, deny_before_lookup,
    evaluate, evaluate_handoff, parse_policy,
};

/// Questions waiting for the user at once, and per scope. Past either, a connection that would
/// ask is denied: a workload that opens connections in a loop must not bury the user in prompts
/// or hold the core's memory.
pub const MAX_PENDING: usize = 64;
pub const MAX_PENDING_PER_SCOPE: usize = 8;
/// How long a connection is held for an answer. Clients time out by themselves around then.
pub const APPROVAL_WAIT: Duration = Duration::from_secs(60);

/// The rules the app applies. `policy` is None until the app sends rules, and when it has none
/// it may apply: everything but local services is then denied.
#[derive(Default)]
pub struct Rules {
    pub policy: Option<Policy>,
    pub host: Vec<IpAddr>,
}

/// What it takes to decide an open connection again. Only scopes that enforce keep one.
pub struct Guard {
    pub request: Request,
    /// Opened because the user allowed it once. It then stays open when no rule allows it any
    /// more: the approval was for that operation, until it ends. A deny rule still closes it.
    pub approved: bool,
    pub local_services: Arc<Vec<LocalService>>,
    pub proxy: Option<(String, u16)>,
}

/// How a question ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    AllowOnce,
    Deny,
    Expired,
    /// The scope closed while the question waited.
    Closed,
    /// Too many questions were waiting already.
    Busy,
}

impl Answer {
    pub fn as_str(self) -> &'static str {
        match self {
            Answer::AllowOnce => "allowed",
            Answer::Deny => "denied",
            Answer::Expired => "expired",
            Answer::Closed => "closed",
            Answer::Busy => "busy",
        }
    }
}

pub struct Waiting {
    scope: String,
    tx: oneshot::Sender<Answer>,
}

// The decision that closes or refuses a connection under these rules, if they deny it.
fn denies(rules: &Rules, g: &Guard) -> Option<Decision> {
    let ctx = Context {
        local_services: &g.local_services,
        host_addresses: &rules.host,
        approved: g.approved,
        proxy: g.proxy.as_ref().map(|(h, p)| (h.as_str(), *p)),
    };
    let decision = evaluate(rules.policy.as_ref(), &g.request, &ctx);
    (decision.action != Verdict::Allow).then_some(Decision {
        action: Verdict::Deny,
        ..decision
    })
}

impl Core {
    pub(crate) fn set_rules(&self, text: Option<&str>, host: &[String]) -> Result<(), String> {
        let host: Vec<IpAddr> = host.iter().filter_map(|h| parse_ip(h)).collect();
        let parsed = text.map(parse_policy).transpose();
        // The app sends only rules it checked with the same reader; if this one disagrees, no
        // policy applies rather than part of one.
        let (policy, result) = match parsed {
            Ok(policy) => (policy, Ok(())),
            Err(errors) => {
                let listed: Vec<String> = errors
                    .iter()
                    .take(5)
                    .map(|e| format!("{}: {}", e.path, e.message))
                    .collect();
                (
                    None,
                    Err(format!("the rules are invalid: {}", listed.join("; "))),
                )
            }
        };
        *self.rules.write().unwrap() = Arc::new(Rules { policy, host });
        self.redecide();
        result
    }

    /// Closes the open connections of enforcing scopes that the rules now deny. New
    /// connections use the new rules at once.
    fn redecide(&self) {
        let rules = Arc::clone(&self.rules.read().unwrap());
        for live in self.active.lock().unwrap().values() {
            let guard = live.guard.lock().unwrap();
            let Some(g) = guard.as_ref() else { continue };
            if denies(&rules, g).is_some() {
                live.cancel.notify_one();
            }
        }
    }

    /// The decision that refuses a connection under the rules as they are now, if they deny it.
    pub fn denies_now(&self, g: &Guard) -> Option<Decision> {
        denies(&self.rules.read().unwrap(), g)
    }

    /// A launch ended: its waiting questions end, so none can pass to whatever runs next.
    pub(crate) fn end_launch(&self, scope: &str) {
        // Dropping the sender ends the wait as Closed.
        self.pending.lock().unwrap().retain(|_, w| w.scope != scope);
    }

    pub(crate) fn answer(&self, id: &str, answer: &str) -> Result<(), Refusal> {
        let answer = match answer {
            "allowOnce" => Answer::AllowOnce,
            "deny" => Answer::Deny,
            _ => return Err(("bad-request", "answer is allowOnce or deny".into())),
        };
        let waiting = self.pending.lock().unwrap().remove(id).ok_or((
            "unknown-pending",
            "no connection waits on this question; it expired or was answered".to_string(),
        ))?;
        // The connection may have gone meanwhile; the answer then has nothing to do.
        let _ = waiting.tx.send(answer);
        Ok(())
    }

    pub(crate) fn query(
        &self,
        kind: &str,
        request: &Value,
        source: Option<&Source>,
    ) -> Result<Decision, String> {
        let rules = Arc::clone(&self.rules.read().unwrap());
        match kind {
            "connection" => {
                let ctx = Context {
                    host_addresses: &rules.host,
                    ..Context::default()
                };
                Ok(match Request::from_json(request) {
                    Ok(request) => evaluate(rules.policy.as_ref(), &request, &ctx),
                    Err(_) => Decision::invalid(),
                })
            }
            "handoff" => Ok(evaluate_handoff(rules.policy.as_ref(), source)),
            other => Err(format!("unknown query {other}")),
        }
    }

    /// Decides a connection with the rules as they are now. `approved` is for the connection the
    /// user has just allowed once, and only for it: the rules may have changed while the user read
    /// the prompt, and a deny rule still wins.
    pub fn decide(
        &self,
        scope: &ScopeInfo,
        request: &Request,
        proxy: Option<(&str, u16)>,
        approved: bool,
    ) -> Decision {
        let rules = Arc::clone(&self.rules.read().unwrap());
        let ctx = Context {
            local_services: &scope.local_services,
            host_addresses: &rules.host,
            approved,
            proxy,
        };
        evaluate(rules.policy.as_ref(), request, &ctx)
    }

    /// The deny a name gets before it is looked up, if its addresses cannot change it.
    pub fn deny_before_lookup(&self, scope: &ScopeInfo, request: &Request) -> Option<Decision> {
        let rules = Arc::clone(&self.rules.read().unwrap());
        let ctx = Context {
            local_services: &scope.local_services,
            host_addresses: &rules.host,
            ..Context::default()
        };
        deny_before_lookup(rules.policy.as_ref(), request, &ctx)
    }

    /// Holds a connection while the app asks the user, and returns the answer. Only the app can
    /// answer, through the core's input.
    pub async fn ask(&self, scope: &ScopeInfo, conn: u64, destination: &Destination) -> Answer {
        let (tx, rx) = oneshot::channel();
        let wait = *self.approval_wait.lock().unwrap();
        let id = {
            let mut pending = self.pending.lock().unwrap();
            let mine = pending.values().filter(|w| w.scope == scope.name).count();
            if pending.len() >= MAX_PENDING || mine >= MAX_PENDING_PER_SCOPE {
                return Answer::Busy;
            }
            let id = format!(
                "pending-{}",
                self.next_pending.fetch_add(1, Ordering::Relaxed)
            );
            pending.insert(
                id.clone(),
                Waiting {
                    scope: scope.name.clone(),
                    tx,
                },
            );
            id
        };
        self.emit(json!({
            "event": "pending", "id": id, "conn": conn, "scope": scope.name,
            "protocol": destination.protocol, "host": destination.host, "port": destination.port,
            "timeoutMs": wait.as_millis() as u64,
        }));
        let answer = match tokio::time::timeout(wait, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Answer::Closed,
            Err(_) => Answer::Expired,
        };
        // Expired: nobody answered, so the question is still listed.
        self.pending.lock().unwrap().remove(&id);
        self.emit(json!({ "event": "pendingEnded", "id": id, "result": answer.as_str() }));
        answer
    }
}
