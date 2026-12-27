//! The outbound rules: deciding one connection (docs/outbound.md). The core asks before it
//! connects and acts on the answer; nothing here connects, resolves or blocks.
//!
//! This is the one evaluator for the core's connections. The app still has the same rules in
//! src/network/policy.js for Electron's requests until those ask the core too (#468); the
//! shared fixtures in test/fixtures/outbound-policy.json keep the two in step until then.

pub mod addresses;
pub mod approvals;
pub mod coverage;
pub mod destinations;
pub mod rules;

use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use addresses::{address_class, cidr_covers, format_ip, is_host_address, parse_ip};
use approvals::Approvals;
use destinations::{Destination, destination_from, host_matches, normalize_host};
use rules::{Action, Rule};
pub use rules::{Policy, PolicyError, parse_policy};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Monitor,
    Standard,
    Strict,
    Offline,
}

/// Where a rule or mode applies. Repositories and worktrees are named as the app stores them
/// (the repository's id and the worktree's folder), and compared exactly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    App,
    Repository(String),
    Worktree(String),
}

impl Scope {
    pub fn key(&self) -> String {
        match self {
            Scope::App => "app".into(),
            Scope::Repository(r) => format!("repository:{r}"),
            Scope::Worktree(w) => format!("worktree:{w}"),
        }
    }
}

/// Who opens a connection. `app` is Worktabs itself, `workload` is code-server, an extension,
/// an agent, a terminal or a job for one worktree, with the scope it was started in, and
/// `unknown` is anything that cannot be attributed: it gets the app's rules, never a tab's.
/// `launch` names one start of the workload, so an approval cannot outlive it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Source {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<String>,
}

impl Source {
    fn valid(&self) -> bool {
        matches!(self.kind.as_str(), "app" | "workload" | "unknown")
    }

    /// Only a known source with a launch can be asked about: the approval binds to it.
    pub fn approvable(&self) -> bool {
        matches!(self.kind.as_str(), "workload" | "app")
            && self.launch.as_deref().is_some_and(|l| !l.is_empty())
    }

    /// The scopes that apply, most specific first. Only a workload has a repository and a
    /// worktree: an unknown source must never borrow the scope of the tab in front.
    pub fn chain(&self) -> Vec<Scope> {
        let mut chain = Vec::new();
        if self.kind == "workload" {
            if let Some(w) = self.worktree.as_ref().filter(|w| !w.is_empty()) {
                chain.push(Scope::Worktree(w.clone()));
            }
            if let Some(r) = self.repository.as_ref().filter(|r| !r.is_empty()) {
                chain.push(Scope::Repository(r.clone()));
            }
        }
        chain.push(Scope::App);
        chain
    }
}

/// A request that cannot be decided at all, answered with `invalid-request`.
#[derive(Debug)]
pub struct Invalid;

/// Where a declared upstream proxy is asked to connect, when the caller sees it before the
/// request reaches the proxy (a CONNECT line or an absolute URL).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    None,
    Invalid,
    Some(Destination),
}

/// One connection to decide. `addresses` are those the caller resolved and will connect to;
/// empty when it cannot know them before connecting, and the decision then says `unresolved`.
#[derive(Clone, Debug)]
pub struct Request {
    pub source: Source,
    pub destination: Destination,
    pub addresses: Vec<IpAddr>,
    pub target: Target,
}

impl Request {
    /// A request as the app writes it. Err when it cannot be decided at all, which the caller
    /// answers with `invalid-request`.
    pub fn from_json(value: &Value) -> Result<Request, Invalid> {
        let object = value.as_object().ok_or(Invalid)?;
        let destination = object
            .get("destination")
            .and_then(destination_from)
            .ok_or(Invalid)?;
        let source: Source = object
            .get("source")
            .and_then(|s| serde_json::from_value(s.clone()).ok())
            .filter(Source::valid)
            .ok_or(Invalid)?;
        // An IP literal is its own address: given addresses are not read.
        let addresses = if parse_ip(&destination.host).is_some() {
            Vec::new()
        } else {
            match object.get("addresses") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(list)) => list
                    .iter()
                    .map(|a| a.as_str().and_then(parse_ip).ok_or(Invalid))
                    .collect::<Result<_, _>>()?,
                Some(_) => return Err(Invalid),
            }
        };
        let target = match object.get("target") {
            None => Target::None,
            Some(t) => destination_from(t).map_or(Target::Invalid, Target::Some),
        };
        Ok(Request {
            source,
            destination,
            addresses,
            target,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Allow,
    Deny,
    Prompt,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Matched {
    pub action: Verdict,
    pub reason: &'static str,
    pub rule: Option<String>,
}

/// What to do with the connection. In Monitor, `action` is always `allow` and `matched` says
/// what the rules alone would have done. `addresses` are those of the request that may be
/// connected to; `unresolved` says the request had none, so rules on ranges and internal
/// addresses could not apply. `via` is `upstream-proxy` for a hop to a declared upstream proxy.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Decision {
    pub action: Verdict,
    pub reason: &'static str,
    pub mode: Option<Mode>,
    pub rule: Option<String>,
    pub scope: Option<String>,
    pub addresses: Vec<String>,
    pub unresolved: bool,
    pub approval: Option<String>,
    pub via: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched: Option<Matched>,
}

impl Decision {
    fn new(action: Verdict, reason: &'static str) -> Decision {
        Decision {
            action,
            reason,
            mode: None,
            rule: None,
            scope: None,
            addresses: Vec::new(),
            unresolved: false,
            approval: None,
            via: None,
            matched: None,
        }
    }

    pub fn invalid() -> Decision {
        Decision::new(Verdict::Deny, "invalid-request")
    }

    /// The decision on a path that cannot enforce: allowed, with what the rules would have done
    /// in `matched`. Strict's prompt counts as a denial there, since nothing could have asked.
    pub fn recorded(self) -> Decision {
        if self.reason == "monitor" {
            return self;
        }
        let matched = Matched {
            action: if self.action == Verdict::Allow {
                Verdict::Allow
            } else {
                Verdict::Deny
            },
            reason: self.reason,
            rule: self.rule.clone(),
        };
        Decision {
            action: Verdict::Allow,
            reason: "monitor",
            matched: Some(matched),
            ..self
        }
    }
}

/// An endpoint a tab needs to work, allowed in every mode (docs/outbound.md#local-services).
#[derive(Clone, Debug, Deserialize)]
pub struct LocalService {
    #[serde(default)]
    pub protocol: Option<String>,
    pub host: String,
    pub port: u16,
}

/// What a decision may use besides the policy. `proxy` is an upstream proxy that counts as
/// declared for this request: the one the core itself chains a scope through.
#[derive(Default)]
pub struct Context<'a> {
    pub local_services: &'a [LocalService],
    pub host_addresses: &'a [IpAddr],
    pub approvals: Option<&'a mut Approvals>,
    pub now: i64,
    pub proxy: Option<(&'a str, u16)>,
}

fn mode_for(policy: &Policy, chain: &[Scope]) -> (Mode, String) {
    for scope in chain {
        if let Some((_, mode)) = policy.scopes.iter().find(|(s, _)| s == scope) {
            return (*mode, scope.key());
        }
    }
    (policy.mode, "app".into())
}

fn rule_matches(rule: &Rule, destination: &Destination, address: Option<&IpAddr>) -> bool {
    if rule
        .protocols
        .as_ref()
        .is_some_and(|p| !p.contains(&destination.protocol))
    {
        return false;
    }
    if rule.ports.as_ref().is_some_and(|ports| {
        !ports
            .iter()
            .any(|(from, to)| (*from..=*to).contains(&destination.port))
    }) {
        return false;
    }
    match (&rule.host, &rule.cidr) {
        (Some(host), _) => host_matches(host, &destination.host),
        (None, Some(cidr)) => address.is_some_and(|a| cidr_covers(cidr, a)),
        (None, None) => false,
    }
}

/// One address of an upstream proxy and the rule on it, if any.
type Hop<'p> = (Option<IpAddr>, Option<Match<'p>>);

struct Match<'p> {
    rule: &'p Rule,
    scope: String,
}

/// The rule that decides, most specific scope first. Within one scope a deny wins over an
/// allow, so adding an allow never undoes a deny beside it. `internal` is set only in Strict and
/// Offline for an internal address: a name rule then allows only public addresses unless it
/// says `internal`, so a name cannot be pointed at an internal address to pass.
fn rule_for<'p>(
    policy: &'p Policy,
    chain: &[Scope],
    destination: &Destination,
    address: Option<&IpAddr>,
    internal: bool,
) -> Option<Match<'p>> {
    for scope in chain {
        let mut first = None;
        for rule in policy.rules.iter().filter(|r| r.scope == *scope) {
            if !rule_matches(rule, destination, address) {
                continue;
            }
            let usable = rule.action == Action::Deny
                || !internal
                || rule
                    .host
                    .as_ref()
                    .is_none_or(|h| parse_ip(&h.host).is_some())
                || rule.internal;
            if !usable {
                continue;
            }
            if rule.action == Action::Deny {
                first = Some(rule);
                break;
            }
            first.get_or_insert(rule);
        }
        if let Some(rule) = first {
            return Some(Match {
                rule,
                scope: scope.key(),
            });
        }
    }
    None
}

fn is_local_service(
    services: &[LocalService],
    destination: &Destination,
    addresses: &[Option<IpAddr>],
    host: &[IpAddr],
) -> bool {
    services.iter().any(|s| {
        s.protocol
            .as_ref()
            .is_none_or(|p| p.is_empty() || *p == destination.protocol)
            && s.port == destination.port
            && normalize_host(&s.host).as_deref() == Some(destination.host.as_str())
    }) &&
        // A local service by name must still resolve to this machine. Without addresses that is
        // known only for localhost and the names under it, which always mean loopback.
        addresses.iter().all(|a| match a {
            Some(ip) => address_class(ip, &[]) == "loopback" || is_host_address(ip, host),
            None => destination.host == "localhost" || destination.host.ends_with(".localhost"),
        })
}

struct Judged {
    address: Option<IpAddr>,
    action: Verdict,
    reason: &'static str,
    rule: Option<String>,
    scope: Option<String>,
}

/// Decides one connection. Each address the caller will connect to is judged by itself, and
/// only the allowed ones are returned, so the caller connects to addresses that were judged and
/// a second lookup cannot swap in another (DNS rebinding). The local services the tab needs are
/// allowed in every mode, ahead of any rule, and only as the exact endpoints given.
pub fn evaluate(policy: Option<&Policy>, request: &Request, ctx: &mut Context) -> Decision {
    evaluate_with(policy, request, ctx, true)
}

/// The deny a name gets whatever it resolves to, decided before it is looked up, so a denied
/// name never reaches DNS (where it could carry data out by itself). None when the addresses
/// could change the outcome: an IP literal (nothing to look up), a local service or declared
/// proxy endpoint, a range rule in the source's scopes, or in Offline a name rule that allows
/// (it opens internal addresses only). Otherwise the rules see the name the same way resolved
/// or not: a deny rule wins in its scope whatever the addresses, and an internal address only
/// takes allows away.
pub fn deny_before_lookup(
    policy: Option<&Policy>,
    request: &Request,
    ctx: &mut Context,
) -> Option<Decision> {
    let destination = &request.destination;
    if parse_ip(&destination.host).is_some()
        || request.target != Target::None
        || ctx
            .local_services
            .iter()
            .any(|s| s.host == destination.host && s.port == destination.port)
    {
        return None;
    }
    if let Some(policy) = policy {
        let chain = request.source.chain();
        let in_chain = |r: &&Rule| chain.contains(&r.scope);
        let declared = policy
            .proxies
            .iter()
            .any(|p| p.host == destination.host && p.port == destination.port);
        let offline_allow = mode_for(policy, &chain).0 == Mode::Offline
            && policy
                .rules
                .iter()
                .filter(in_chain)
                .any(|r| r.action == Action::Allow && rule_matches(r, destination, None));
        if declared
            || offline_allow
            || policy
                .rules
                .iter()
                .filter(in_chain)
                .any(|r| r.cidr.is_some())
        {
            return None;
        }
    }
    let unresolved = Request {
        addresses: Vec::new(),
        ..request.clone()
    };
    let decision = evaluate(policy, &unresolved, ctx);
    (decision.action == Verdict::Deny).then_some(decision)
}

fn evaluate_with(
    policy: Option<&Policy>,
    request: &Request,
    ctx: &mut Context,
    proxies: bool,
) -> Decision {
    let destination = &request.destination;
    let given = match parse_ip(&destination.host) {
        Some(literal) => vec![literal],
        None => request.addresses.clone(),
    };
    let unresolved = given.is_empty();
    let addresses: Vec<Option<IpAddr>> = if unresolved {
        vec![None]
    } else {
        given.iter().copied().map(Some).collect()
    };
    let all: Vec<String> = given.iter().map(format_ip).collect();
    if is_local_service(
        ctx.local_services,
        destination,
        &addresses,
        ctx.host_addresses,
    ) {
        return Decision {
            addresses: all,
            unresolved,
            ..Decision::new(Verdict::Allow, "local-service")
        };
    }
    let Some(policy) = policy else {
        return Decision {
            unresolved,
            ..Decision::new(Verdict::Deny, "policy-unavailable")
        };
    };
    let chain = request.source.chain();
    let (mode, mode_scope) = mode_for(policy, &chain);
    let declared = policy
        .proxies
        .iter()
        .any(|p| p.host == destination.host && p.port == destination.port)
        || ctx
            .proxy
            .is_some_and(|(host, port)| host == destination.host && port == destination.port);
    if proxies && declared {
        return through_proxy(policy, request, ctx, mode, &chain, &addresses, &all);
    }
    if request.target != Target::None {
        return Decision::invalid();
    }
    let approval = match (mode, ctx.approvals.as_deref_mut()) {
        (Mode::Strict, Some(approvals)) => approvals.find(&request.source, destination, ctx.now),
        _ => None,
    };
    let strictish = matches!(mode, Mode::Strict | Mode::Offline);
    let judging = if mode == Mode::Monitor {
        Mode::Standard
    } else {
        mode
    };
    let judged: Vec<Judged> = addresses
        .iter()
        .map(|address| {
            let internal = address
                .as_ref()
                .is_some_and(|a| address_class(a, ctx.host_addresses) != "public");
            let found = rule_for(
                policy,
                &chain,
                destination,
                address.as_ref(),
                internal && strictish,
            );
            judge(
                *address,
                judging,
                found,
                internal,
                approval.is_some(),
                &request.source,
            )
        })
        .collect();
    let allowed: Vec<&Judged> = judged
        .iter()
        .filter(|j| j.action == Verdict::Allow)
        .collect();
    let chosen = allowed
        .first()
        .copied()
        .or_else(|| judged.iter().find(|j| j.action == Verdict::Prompt))
        .unwrap_or(&judged[0]);
    let mut result = Decision {
        mode: Some(mode),
        rule: chosen.rule.clone(),
        scope: Some(chosen.scope.clone().unwrap_or(mode_scope)),
        addresses: allowed
            .iter()
            .filter_map(|j| j.address.as_ref().map(format_ip))
            .collect(),
        unresolved,
        ..Decision::new(chosen.action, chosen.reason)
    };
    if mode == Mode::Monitor {
        return Decision {
            action: Verdict::Allow,
            reason: "monitor",
            addresses: all,
            matched: Some(Matched {
                action: if chosen.action == Verdict::Deny {
                    Verdict::Deny
                } else {
                    Verdict::Allow
                },
                reason: chosen.reason,
                rule: chosen.rule.clone(),
            }),
            ..result
        };
    }
    // The approval is used when any address returned depends on it, not only the first.
    if allowed.iter().any(|j| j.reason == "approval")
        && let (Some(id), Some(approvals)) = (approval, ctx.approvals.as_deref_mut())
    {
        approvals.consume(&id);
        result.approval = Some(id);
    }
    result
}

/// A connection to a declared upstream proxy. The proxy's address is not judged as an internal
/// destination, which would stop all traffic through it, and the proxy is not an allow for
/// everything it relays either:
/// - With a target, the rules decide the target as if it were connected to directly. The proxy
///   resolves it, so its addresses are never known here (`unresolved`).
/// - Without one, only a rule on the proxy endpoint itself decides. Otherwise Monitor and
///   Standard allow it, Strict denies it (an approval would cover whatever the proxy relays),
///   and Offline denies it, since the proxy leads out.
fn through_proxy(
    policy: &Policy,
    request: &Request,
    ctx: &mut Context,
    mode: Mode,
    chain: &[Scope],
    addresses: &[Option<IpAddr>],
    all: &[String],
) -> Decision {
    let via = Some("upstream-proxy");
    let unresolved = addresses[0].is_none();
    let hops: Vec<Hop> = addresses
        .iter()
        .map(|a| {
            (
                *a,
                rule_for(policy, chain, &request.destination, a.as_ref(), false),
            )
        })
        .collect();
    let id = |m: &Option<Match>| m.as_ref().map(|m| m.rule.id.clone());
    let scope_of = |m: &Option<Match>| m.as_ref().map(|m| m.scope.clone());
    let denies = |m: &Option<Match>| m.as_ref().is_some_and(|m| m.rule.action == Action::Deny);
    let formatted = |items: &[&Hop]| -> Vec<String> {
        items
            .iter()
            .filter_map(|(a, _)| a.as_ref().map(format_ip))
            .collect()
    };
    match &request.target {
        Target::Invalid => Decision {
            via,
            ..Decision::invalid()
        },
        Target::Some(target) => {
            let open: Vec<&Hop> = hops.iter().filter(|(_, m)| !denies(m)).collect();
            if open.is_empty() {
                let denied = Decision {
                    mode: Some(mode),
                    rule: id(&hops[0].1),
                    scope: scope_of(&hops[0].1),
                    via,
                    unresolved,
                    ..Decision::new(Verdict::Deny, "rule-deny")
                };
                if mode != Mode::Monitor {
                    return denied;
                }
                return Decision {
                    action: Verdict::Allow,
                    reason: "monitor",
                    addresses: all.to_vec(),
                    unresolved: true,
                    matched: Some(Matched {
                        action: Verdict::Deny,
                        reason: "rule-deny",
                        rule: id(&hops[0].1),
                    }),
                    ..denied
                };
            }
            // The target is decided by itself: not as a local service (it is the proxy's
            // machine that would connect to it), and not as another proxy hop.
            let inner_request = Request {
                source: request.source.clone(),
                destination: target.clone(),
                addresses: Vec::new(),
                target: Target::None,
            };
            let mut inner_ctx = Context {
                local_services: &[],
                host_addresses: ctx.host_addresses,
                approvals: ctx.approvals.as_deref_mut(),
                now: ctx.now,
                proxy: None,
            };
            let inner = evaluate_with(Some(policy), &inner_request, &mut inner_ctx, false);
            let addresses = if inner.action != Verdict::Allow {
                Vec::new()
            } else if mode == Mode::Monitor {
                all.to_vec()
            } else {
                formatted(&open)
            };
            Decision {
                addresses,
                unresolved: true,
                via,
                ..inner
            }
        }
        Target::None => {
            let judged: Vec<(&Hop, Verdict, &'static str)> = hops
                .iter()
                .map(|hop| {
                    let (action, reason) = if denies(&hop.1) {
                        (Verdict::Deny, "rule-deny")
                    } else if mode == Mode::Offline {
                        (Verdict::Deny, "offline")
                    } else if hop.1.is_some() {
                        (Verdict::Allow, "rule-allow")
                    } else if mode == Mode::Strict {
                        (Verdict::Deny, "proxy-target-unknown")
                    } else {
                        (Verdict::Allow, "upstream-proxy")
                    };
                    (hop, action, reason)
                })
                .collect();
            let allowed: Vec<_> = judged
                .iter()
                .filter(|(_, a, _)| *a == Verdict::Allow)
                .collect();
            let chosen = allowed.first().copied().unwrap_or(&judged[0]);
            let base = Decision {
                mode: Some(mode),
                rule: id(&chosen.0.1),
                scope: scope_of(&chosen.0.1),
                via,
                unresolved,
                ..Decision::new(chosen.1, chosen.2)
            };
            if mode == Mode::Monitor {
                return Decision {
                    action: Verdict::Allow,
                    reason: "monitor",
                    addresses: all.to_vec(),
                    matched: Some(Matched {
                        action: chosen.1,
                        reason: chosen.2,
                        rule: id(&chosen.0.1),
                    }),
                    ..base
                };
            }
            let hops: Vec<_> = allowed.iter().map(|(hop, _, _)| *hop).collect();
            Decision {
                addresses: formatted(&hops),
                ..base
            }
        }
    }
}

fn judge(
    address: Option<IpAddr>,
    mode: Mode,
    found: Option<Match>,
    internal: bool,
    approval: bool,
    source: &Source,
) -> Judged {
    let (rule, scope) = match &found {
        Some(m) => (Some(m.rule.id.clone()), Some(m.scope.clone())),
        None => (None, None),
    };
    let with = |action, reason| Judged {
        address,
        action,
        reason,
        rule: rule.clone(),
        scope: scope.clone(),
    };
    let without = |action, reason| Judged {
        address,
        action,
        reason,
        rule: None,
        scope: None,
    };
    let allows = found.as_ref().map(|m| m.rule.action == Action::Allow);
    if allows == Some(false) {
        return with(Verdict::Deny, "rule-deny");
    }
    if mode == Mode::Offline {
        // Offline keeps traffic on this machine and the local network: an allow rule still
        // opens an internal address, never a public one.
        return if allows == Some(true) && internal {
            with(Verdict::Allow, "rule-allow")
        } else {
            without(Verdict::Deny, "offline")
        };
    }
    if allows == Some(true) {
        return with(Verdict::Allow, "rule-allow");
    }
    if mode == Mode::Standard {
        return without(Verdict::Allow, "default-allow");
    }
    // An approval is for the name the user saw. Internal addresses need a rule that names them.
    if internal {
        return without(Verdict::Deny, "internal-address");
    }
    if approval {
        return without(Verdict::Allow, "approval");
    }
    if source.kind == "unknown" {
        return without(Verdict::Deny, "unknown-source");
    }
    if source.approvable() {
        without(Verdict::Prompt, "not-allowed")
    } else {
        without(Verdict::Deny, "not-allowed")
    }
}

/// A link handed to another app by its scheme (mailto:, vscode:, a custom one), which names no
/// destination the rules can match: no rule can allow it. Standard lets it go and Monitor
/// records it; Strict and Offline deny it, as they deny what no rule allows.
pub fn evaluate_handoff(policy: Option<&Policy>, source: Option<&Source>) -> Decision {
    let Some(source) = source.filter(|s| s.valid()) else {
        return Decision::invalid();
    };
    let Some(policy) = policy else {
        return Decision::new(Verdict::Deny, "policy-unavailable");
    };
    let (mode, scope) = mode_for(policy, &source.chain());
    let base = Decision {
        mode: Some(mode),
        scope: Some(scope),
        ..Decision::new(Verdict::Allow, "default-allow")
    };
    match mode {
        Mode::Monitor => Decision {
            reason: "monitor",
            matched: Some(Matched {
                action: Verdict::Allow,
                reason: "default-allow",
                rule: None,
            }),
            ..base
        },
        Mode::Standard => base,
        Mode::Offline => Decision {
            action: Verdict::Deny,
            reason: "offline",
            ..base
        },
        Mode::Strict => Decision {
            action: Verdict::Deny,
            reason: if source.kind == "unknown" {
                "unknown-source"
            } else {
                "not-allowed"
            },
            ..base
        },
    }
}

/// Whether an open connection must close after the policy changed. It is decided again without
/// approvals, and closed when it is now denied. One that no rule allows any more but was opened
/// with an approval stays: the approval was for that operation, until it ends.
pub fn should_close(
    policy: Option<&Policy>,
    request: &Request,
    approved: bool,
    ctx: &mut Context,
) -> bool {
    let mut ctx = Context {
        local_services: ctx.local_services,
        host_addresses: ctx.host_addresses,
        approvals: None,
        now: ctx.now,
        proxy: ctx.proxy,
    };
    match evaluate(policy, request, &mut ctx).action {
        Verdict::Deny => true,
        Verdict::Prompt => !approved,
        Verdict::Allow => false,
    }
}
