//! The shared cases of the outbound rules (test/fixtures/outbound-policy.json). The app's tests
//! run the same file against src/network, so both evaluators give the same results while both
//! exist (#466).

use std::net::IpAddr;

use serde_json::{Value, json};
use worktabs_core::policy::addresses::{address_class, format_ip, parse_ip};
use worktabs_core::policy::approvals::Approvals;
use worktabs_core::policy::coverage::{Capability, coverage_report, launch_check};
use worktabs_core::policy::destinations::{destination_from, normalize_host};
use worktabs_core::policy::{
    Context, Decision, LocalService, Mode, Policy, Request, Source, Verdict, deny_before_lookup,
    evaluate, evaluate_handoff, parse_policy, should_close,
};

fn fixtures() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../test/fixtures/outbound-policy.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("the shared fixtures"))
        .expect("valid JSON")
}

fn policy_of(document: &Value) -> Option<Policy> {
    if document.is_null() {
        return None;
    }
    Some(parse_policy(&document.to_string()).expect("a valid policy"))
}

fn ips(value: Option<&Value>) -> Vec<IpAddr> {
    value
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|a| a.as_str().and_then(parse_ip))
                .collect()
        })
        .unwrap_or_default()
}

fn decide(policy: Option<&Policy>, request: &Value, ctx: &mut Context) -> Value {
    let decision = match Request::from_json(request) {
        Ok(request) => evaluate(policy, &request, ctx),
        Err(_) => Decision::invalid(),
    };
    serde_json::to_value(decision).unwrap()
}

#[test]
fn addresses() {
    for case in fixtures()["addresses"].as_array().unwrap() {
        let ip = case["ip"].as_str().unwrap();
        let host = ips(case.get("hostAddresses"));
        let parsed = parse_ip(ip);
        assert_eq!(
            json!(parsed.map(|p| format_ip(&p))),
            case["formatted"],
            "{ip}"
        );
        assert_eq!(
            json!(parsed.map(|p| address_class(&p, &host))),
            case["class"],
            "{ip}"
        );
    }
}

#[test]
fn hosts() {
    for case in fixtures()["hosts"].as_array().unwrap() {
        let host = case["host"].as_str().unwrap();
        assert_eq!(json!(normalize_host(host)), case["normalized"], "{host}");
    }
}

#[test]
fn rules_files() {
    // The same problems, in any order: Rust reads an object's fields in key order.
    let sorted = |v: Value| {
        let mut list: Vec<String> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e.to_string())
            .collect();
        list.sort();
        list
    };
    for case in fixtures()["documents"].as_array().unwrap() {
        let errors = match parse_policy(case["text"].as_str().unwrap()) {
            Ok(_) => json!([]),
            Err(errors) => serde_json::to_value(errors).unwrap(),
        };
        assert_eq!(
            sorted(errors),
            sorted(case["errors"].clone()),
            "{}",
            case["name"]
        );
    }
    let many: Vec<Value> = (0..2001)
        .map(|i| json!({ "id": format!("r{i}"), "action": "allow", "host": "a.example" }))
        .collect();
    let errors = parse_policy(&json!({ "version": 1, "rules": many }).to_string()).unwrap_err();
    assert_eq!(errors[0].path, "rules");
}

#[test]
fn decisions() {
    for case in fixtures()["decisions"].as_array().unwrap() {
        let name = &case["name"];
        let policy = policy_of(&case["policy"]);
        let context = case.get("context").cloned().unwrap_or(json!({}));
        let services: Vec<LocalService> = context
            .get("localServices")
            .map(|s| serde_json::from_value(s.clone()).unwrap())
            .unwrap_or_default();
        let host = ips(context.get("hostAddresses"));
        let mut approvals = Approvals::default();
        for grant in case
            .get("grants")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let source: Source = serde_json::from_value(grant["source"].clone()).unwrap();
            let destination = destination_from(&grant["destination"]).unwrap();
            approvals.grant(&source, &destination, grant["expiresAt"].as_i64().unwrap());
        }
        if let Some(launch) = case.get("revoke").and_then(Value::as_str) {
            approvals.revoke_launch(launch);
        }
        for (i, step) in case["steps"].as_array().unwrap().iter().enumerate() {
            let mut ctx = Context {
                local_services: &services,
                host_addresses: &host,
                approvals: Some(&mut approvals),
                now: context.get("now").and_then(Value::as_i64).unwrap_or(0),
                proxy: None,
            };
            let result = decide(policy.as_ref(), &step["request"], &mut ctx);
            assert_eq!(result, step["expect"], "{name} [{i}]");
        }
    }
}

#[test]
fn handoffs_coverage_and_closing() {
    let all = fixtures();
    for case in all["handoffs"].as_array().unwrap() {
        let source: Option<Source> = serde_json::from_value(case["source"].clone()).ok();
        let result = evaluate_handoff(policy_of(&case["policy"]).as_ref(), source.as_ref());
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            case["expect"],
            "{}",
            case["name"]
        );
    }
    for case in all["coverage"].as_array().unwrap() {
        let mode: Mode = serde_json::from_value(case["mode"].clone()).unwrap();
        let capabilities: Vec<Capability> =
            serde_json::from_value(case["capabilities"].clone()).unwrap();
        let report = coverage_report(mode, &capabilities);
        let start = launch_check(&report);
        assert_eq!(
            json!({ "report": report, "start": start }),
            case["expect"],
            "{}",
            case["name"]
        );
    }
    for case in all["close"].as_array().unwrap() {
        let policy = policy_of(&case["policy"]);
        let request = Request::from_json(&case["request"]).unwrap();
        let approved = case["approved"].as_bool().unwrap();
        let close = should_close(policy.as_ref(), &request, approved, &mut Context::default());
        assert_eq!(json!(close), case["close"], "{}", case["name"]);
    }
}

/// A name refused before its lookup must be one the rules deny whatever it resolves to: across
/// every shared case, the deny before the lookup never refuses what the resolved request passes.
#[test]
fn a_deny_before_the_lookup_never_refuses_what_the_addresses_would_pass() {
    let mut refused = 0;
    for case in fixtures()["decisions"].as_array().unwrap() {
        let policy = policy_of(&case["policy"]);
        let context = case.get("context").cloned().unwrap_or(json!({}));
        let services: Vec<LocalService> = context
            .get("localServices")
            .map(|s| serde_json::from_value(s.clone()).unwrap())
            .unwrap_or_default();
        let host = ips(context.get("hostAddresses"));
        for step in case["steps"].as_array().unwrap() {
            let Ok(request) = Request::from_json(&step["request"]) else {
                continue;
            };
            let mut ctx = Context {
                local_services: &services,
                host_addresses: &host,
                ..Context::default()
            };
            let Some(early) = deny_before_lookup(policy.as_ref(), &request, &mut ctx) else {
                continue;
            };
            refused += 1;
            let mut variants = vec![request.addresses.clone()];
            for a in ["127.0.0.1", "10.0.0.1", "93.184.216.34", "::1"] {
                variants.push(vec![a.parse().unwrap()]);
            }
            for addresses in variants {
                let resolved = Request {
                    addresses,
                    ..request.clone()
                };
                let mut ctx = Context {
                    local_services: &services,
                    host_addresses: &host,
                    ..Context::default()
                };
                let late = evaluate(policy.as_ref(), &resolved, &mut ctx);
                assert_eq!(
                    late.action,
                    Verdict::Deny,
                    "{} {early:?} {late:?}",
                    case["name"]
                );
            }
        }
    }
    assert!(
        refused > 10,
        "only {refused} cases were refused before the lookup"
    );
}

#[test]
fn a_deny_before_the_lookup_leaves_what_addresses_can_change() {
    let request = |host: &str| {
        Request::from_json(&json!({
            "source": { "kind": "workload", "worktree": "/w", "launch": "l" },
            "destination": { "protocol": "https", "host": host, "port": 443 },
        }))
        .unwrap()
    };
    let early = |rules: Value, host: &str, services: &[LocalService]| {
        let policy = parse_policy(&rules.to_string()).unwrap();
        let mut ctx = Context {
            local_services: services,
            ..Context::default()
        };
        deny_before_lookup(Some(&policy), &request(host), &mut ctx).map(|d| d.reason)
    };
    let deny = json!({ "version": 1, "mode": "standard",
        "rules": [{ "id": "d", "action": "deny", "host": "paste.test" }] });
    assert_eq!(early(deny.clone(), "paste.test", &[]), Some("rule-deny"));
    assert_eq!(early(deny, "ok.test", &[]), None);
    // A range rule may match the addresses.
    let ranged = json!({ "version": 1, "mode": "standard", "rules": [
        { "id": "d", "action": "deny", "host": "paste.test" },
        { "id": "r", "action": "allow", "cidr": "10.0.0.0/8" }] });
    assert_eq!(early(ranged, "paste.test", &[]), None);
    // Offline lets an allowed name reach internal addresses.
    let offline = json!({ "version": 1, "mode": "offline",
        "rules": [{ "id": "a", "action": "allow", "host": "nas.test" }] });
    assert_eq!(early(offline.clone(), "nas.test", &[]), None);
    assert_eq!(early(offline, "public.test", &[]), Some("offline"));
    // A local service must resolve to this machine to pass.
    let service = LocalService {
        protocol: None,
        host: "devbox.test".into(),
        port: 443,
    };
    let none = json!({ "version": 1, "mode": "offline" });
    assert_eq!(early(none, "devbox.test", &[service]), None);
}
