//! The rules in the core (docs/outbound.md#the-core): the policy the app sends, the questions
//! the core waits on while the user decides, and closing open connections the rules now deny.

use std::net::IpAddr;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::core::{Core, Refusal, ScopeInfo};
use crate::policy::addresses::parse_ip;
use crate::policy::coverage::{Capability, coverage_report, launch_check};
use crate::policy::destinations::Destination;
use crate::policy::{
    Context, Decision, LocalService, Mode, Policy, Request, Source, Verdict, deny_before_lookup,
    evaluate, evaluate_handoff, parse_policy, should_close,
};

/// Questions waiting for the user at once, and per scope. Past either, a connection that would
/// ask is denied: a workload that opens connections in a loop must not bury the user in prompts
/// or hold the core's memory.
pub const MAX_PENDING: usize = 64;
pub const MAX_PENDING_PER_SCOPE: usize = 8;
/// How long a connection is held for an answer. Clients time out by themselves around then.
pub const APPROVAL_WAIT: Duration = Duration::from_secs(60);
/// An answer grants a one-time approval that the connection it was asked for uses at once; it
/// expires soon after in case nothing does.
const APPROVAL_TTL_MS: i64 = 10_000;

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

pub struct Query<'a> {
    pub kind: &'a str,
    pub request: &'a Value,
    pub source: Option<&'a Source>,
    pub mode: &'a Value,
    pub capabilities: &'a Value,
    pub local_services: &'a [LocalService],
}

fn guard_context<'a>(rules: &'a Rules, g: &'a Guard) -> Context<'a> {
    Context {
        local_services: &g.local_services,
        host_addresses: &rules.host,
        approvals: None,
        now: now_ms(),
        proxy: g.proxy.as_ref().map(|(h, p)| (h.as_str(), *p)),
    }
}

fn closes(rules: &Rules, g: &Guard) -> bool {
    should_close(
        rules.policy.as_ref(),
        &g.request,
        g.approved,
        &mut guard_context(rules, g),
    )
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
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
            if closes(&rules, g) {
                live.cancel.notify_one();
            }
        }
    }

    /// The decision that refuses a connection under the rules as they are now, if they deny it.
    pub fn denies_now(&self, g: &Guard) -> Option<Decision> {
        let rules = Arc::clone(&self.rules.read().unwrap());
        closes(&rules, g).then(|| {
            let mut ctx = guard_context(&rules, g);
            Decision {
                action: Verdict::Deny,
                ..evaluate(rules.policy.as_ref(), &g.request, &mut ctx)
            }
        })
    }

    /// A launch ended: its approvals go, and its waiting questions end, so neither can pass to
    /// whatever runs next.
    pub(crate) fn end_launch(&self, scope: &str) {
        self.approvals.lock().unwrap().revoke_launch(scope);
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

    pub(crate) fn query(&self, q: Query) -> Result<Value, String> {
        let rules = Arc::clone(&self.rules.read().unwrap());
        match q.kind {
            "connection" => {
                let mut ctx = Context {
                    local_services: q.local_services,
                    host_addresses: &rules.host,
                    approvals: None,
                    now: now_ms(),
                    proxy: None,
                };
                let decision = match Request::from_json(q.request) {
                    Ok(request) => evaluate(rules.policy.as_ref(), &request, &mut ctx),
                    Err(_) => Decision::invalid(),
                };
                Ok(json!({ "decision": decision }))
            }
            "handoff" => {
                Ok(json!({ "decision": evaluate_handoff(rules.policy.as_ref(), q.source) }))
            }
            "coverage" => {
                let mode: Mode =
                    serde_json::from_value(q.mode.clone()).map_err(|e| format!("mode: {e}"))?;
                let capabilities: Vec<Capability> = serde_json::from_value(q.capabilities.clone())
                    .map_err(|e| format!("capabilities: {e}"))?;
                let report = coverage_report(mode, &capabilities);
                let start = launch_check(&report);
                Ok(json!({ "report": report, "start": start }))
            }
            other => Err(format!("unknown query {other}")),
        }
    }

    /// Decides a connection with the rules as they are now. No approval is used: one exists
    /// only for the connection it was asked for, which `decide_approved` decides.
    pub fn decide(
        &self,
        scope: &ScopeInfo,
        request: &Request,
        proxy: Option<(&str, u16)>,
    ) -> Decision {
        let rules = Arc::clone(&self.rules.read().unwrap());
        let mut ctx = Context {
            local_services: &scope.local_services,
            host_addresses: &rules.host,
            approvals: None,
            now: now_ms(),
            proxy,
        };
        evaluate(rules.policy.as_ref(), request, &mut ctx)
    }

    /// The deny a name gets before it is looked up, if its addresses cannot change it.
    pub fn deny_before_lookup(&self, scope: &ScopeInfo, request: &Request) -> Option<Decision> {
        let rules = Arc::clone(&self.rules.read().unwrap());
        let mut ctx = Context {
            local_services: &scope.local_services,
            host_addresses: &rules.host,
            approvals: None,
            now: now_ms(),
            proxy: None,
        };
        deny_before_lookup(rules.policy.as_ref(), request, &mut ctx)
    }

    /// Decides a connection again after the user allowed it once: grants the approval and
    /// decides in one step, so the approval is used by this connection and no other. The rules
    /// may have changed while the user read the prompt; a deny rule still wins.
    pub fn decide_approved(
        &self,
        scope: &ScopeInfo,
        request: &Request,
        proxy: Option<(&str, u16)>,
        approved: &Destination,
    ) -> Decision {
        let rules = Arc::clone(&self.rules.read().unwrap());
        let mut approvals = self.approvals.lock().unwrap();
        let now = now_ms();
        let granted = approvals.grant(&scope.source, approved, now + APPROVAL_TTL_MS);
        let mut ctx = Context {
            local_services: &scope.local_services,
            host_addresses: &rules.host,
            approvals: Some(&mut approvals),
            now,
            proxy,
        };
        let decision = evaluate(rules.policy.as_ref(), request, &mut ctx);
        if decision.approval.is_none()
            && let Some(id) = granted
        {
            approvals.consume(&id);
        }
        decision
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
