//! What each way out of an environment can do with the rules, apart from the mode the user
//! asked for (docs/outbound.md#coverage). The same behavior as src/network/coverage.js.

use serde::{Deserialize, Serialize};

use super::Mode;

/// A way out of one environment, such as Electron's requests or the core's scopes in a WSL
/// distribution. `level` is `none`, `observe` (sees connections, but a workload can go around
/// it) or `enforce` (decides every connection of the workload it covers). `state` is `active`,
/// `unverified` or `interrupted`. `handoff` marks a path that hands connections to another app.
#[derive(Clone, Debug, Deserialize)]
pub struct Capability {
    pub path: String,
    pub environment: String,
    pub level: String,
    pub state: String,
    #[serde(default)]
    pub handoff: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Protection {
    pub path: String,
    pub environment: String,
    pub requested: Mode,
    /// The mode in effect, or `unavailable`.
    pub effective: String,
    pub state: String,
    pub handoff: Option<String>,
    pub reason: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Report {
    pub mode: Mode,
    pub paths: Vec<Protection>,
    pub gaps: Vec<Protection>,
    pub complete: bool,
}

fn rank(level: &str) -> u8 {
    match level {
        "enforce" => 2,
        "observe" => 1,
        _ => 0,
    }
}

fn mode_name(mode: Mode) -> String {
    serde_json::to_value(mode)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// The mode in effect on one path. Monitor needs a path that observes; the other modes block,
/// so they need one that enforces. When the path cannot do what the mode needs, the mode is
/// `unavailable`: never Monitor, which would let traffic through while the user believes it is
/// protected.
pub fn protection(mode: Mode, capability: &Capability) -> Protection {
    let base = |effective: String, state: String, reason| Protection {
        path: capability.path.clone(),
        environment: capability.environment.clone(),
        requested: mode,
        effective,
        state,
        handoff: capability.handoff.clone(),
        reason,
    };
    if capability.state == "interrupted" {
        return base("unavailable".into(), "interrupted".into(), "interrupted");
    }
    let needed = if mode == Mode::Monitor {
        "observe"
    } else {
        "enforce"
    };
    if rank(&capability.level) < rank(needed) {
        let reason = if rank(&capability.level) == 0 {
            "not-covered"
        } else {
            "monitor-only"
        };
        return base("unavailable".into(), "unsupported".into(), reason);
    }
    // A handoff is a gap even when the hop is covered: what the other app connects to is not.
    let reason = if capability.handoff.is_some() {
        "handoff"
    } else if capability.state == "unverified" {
        "unverified"
    } else {
        "covered"
    };
    base(mode_name(mode), capability.state.clone(), reason)
}

/// The coverage of one launch: the mode on each of its paths, and those where it is not fully
/// in effect.
pub fn coverage_report(mode: Mode, capabilities: &[Capability]) -> Report {
    let paths: Vec<Protection> = capabilities.iter().map(|c| protection(mode, c)).collect();
    let gaps: Vec<Protection> = paths
        .iter()
        .filter(|p| p.reason != "covered")
        .cloned()
        .collect();
    Report {
        mode,
        complete: gaps.is_empty(),
        paths,
        gaps,
    }
}

/// Whether a launch may start. A protected mode starts only when every path it would use can
/// apply it; unverified paths and handoffs start but are shown first. Monitor blocks nothing,
/// so it starts even where nothing is observed, and says so.
pub fn launch_check(report: &Report) -> bool {
    report.mode == Mode::Monitor || report.paths.iter().all(|p| p.effective != "unavailable")
}
