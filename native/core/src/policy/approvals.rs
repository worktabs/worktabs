//! One-time approvals (docs/outbound.md#approvals). Each is for one destination (protocol, host
//! and port) from one scope in one launch, until it expires. The first connection that uses it
//! consumes it, and another scope or launch never matches it. Only the app grants them, through
//! the core's input that no workload can write to.

use super::Source;
use super::destinations::Destination;

struct Grant {
    id: String,
    key: String,
    launch: String,
    expires_at: i64,
}

#[derive(Default)]
pub struct Approvals {
    grants: Vec<Grant>,
    next: u64,
}

fn key(source: &Source, destination: &Destination) -> String {
    let scope = source.chain()[0].key();
    serde_json::json!([
        source.kind,
        scope,
        source.launch,
        destination.protocol,
        destination.host,
        destination.port
    ])
    .to_string()
}

impl Approvals {
    /// Its id, or None for a source that cannot be asked about.
    pub fn grant(
        &mut self,
        source: &Source,
        destination: &Destination,
        expires_at: i64,
    ) -> Option<String> {
        if !source.approvable() {
            return None;
        }
        self.next += 1;
        let id = format!("approval-{}", self.next);
        self.grants.push(Grant {
            id: id.clone(),
            key: key(source, destination),
            launch: source.launch.clone().unwrap_or_default(),
            expires_at,
        });
        Some(id)
    }

    /// The id of an unexpired approval for this request, without consuming it. Expired ones are
    /// dropped on the way.
    pub fn find(&mut self, source: &Source, destination: &Destination, now: i64) -> Option<String> {
        if !source.approvable() {
            return None;
        }
        self.grants.retain(|g| g.expires_at > now);
        let key = key(source, destination);
        self.grants
            .iter()
            .find(|g| g.key == key)
            .map(|g| g.id.clone())
    }

    pub fn consume(&mut self, id: &str) -> bool {
        let before = self.grants.len();
        self.grants.retain(|g| g.id != id);
        self.grants.len() != before
    }

    /// Called when a launch ends, so its approvals cannot pass to whatever runs next.
    pub fn revoke_launch(&mut self, launch: &str) {
        self.grants.retain(|g| g.launch != launch);
    }
}
