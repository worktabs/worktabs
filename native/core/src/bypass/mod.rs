//! Connections that go around the core (#467): a process a tab started that opens a socket of its
//! own instead of using the proxy variables. The core lists the machine's processes and sockets
//! at an interval, follows each tab's processes from its code-server down, and reports the
//! connections they have open that leave this machine. It only reports: nothing is stopped.
//!
//! The processes are followed by their parent, and remembered, because a parent often ends
//! first (`cmd /c start`, `nohup … &`). A job object would follow them without gaps on Windows,
//! but Electron already keeps code-server in a job that ends its processes with Worktabs. A
//! second job inside it would pull in every program a tab starts, so quitting Worktabs would
//! close the browser an agent opened.
//!
//! What the OS is asked is in one module per platform. Following and comparing are here, without
//! the OS, so tests can play out a machine.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::Weak;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::core::Core;

mod command;
#[cfg_attr(windows, path = "windows.rs")]
#[cfg_attr(target_os = "macos", path = "macos.rs")]
#[cfg_attr(not(any(windows, target_os = "macos")), path = "unsupported.rs")]
mod machine;

/// How often the sockets are read. A connection shorter than this can be missed, and each read
/// takes a millisecond or two (docs/outbound.md#connections-around-the-core).
const INTERVAL: Duration = Duration::from_millis(250);

/// Whether this build can read the processes and sockets of its platform.
pub const SUPPORTED: bool = machine::SUPPORTED;

/// A running process. `started` only orders processes and tells two with one id apart.
#[derive(Clone, Debug)]
pub struct Process {
    pub pid: u32,
    pub parent: u32,
    /// Its process group, which outlives its parent. Windows has none.
    pub group: Option<u32>,
    pub started: u64,
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Protocol {
    Tcp,
    Udp,
}

/// A socket of a process. `remote` is missing for a UDP socket whose peer the OS does not say.
#[derive(Clone, Debug)]
pub struct Socket {
    pub pid: u32,
    pub protocol: Protocol,
    pub local: SocketAddr,
    pub remote: Option<SocketAddr>,
    pub listening: bool,
}

/// A connection around the core, as it is reported.
#[derive(Clone, Debug, PartialEq)]
pub struct Bypass {
    pub conn: u64,
    pub scope: String,
    pub process: String,
    pub protocol: Protocol,
    pub remote: Option<SocketAddr>,
    /// What started the process, the outermost first, up to the tab's code-server.
    pub parents: Vec<String>,
    pub detail: Detail,
}

/// What is looked up for a connection once, when it is first seen.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Detail {
    /// The command line, masked (command.rs). None where it could not be read in time.
    pub command: Option<String>,
    /// A name the core itself resolved to the same address. Many sites can share one, so this
    /// does not say that the program meant that name.
    pub same_as: Option<String>,
}

/// How many of the programs above a process are named.
const PARENTS: usize = 3;

/// Two processes can share a socket, so its owner is not part of what identifies it.
type Key = (Protocol, SocketAddr, Option<SocketAddr>);

struct Root {
    pid: u32,
    token: String,
}

struct Member {
    scope: String,
    started: u64,
}

/// A process as of the last list.
struct Seen {
    started: u64,
    name: String,
    /// None once it ended: then it cannot say which tab this one belongs to.
    parent: Option<u32>,
}

#[derive(Default)]
pub struct Tracker {
    /// The code-server of each scope.
    roots: HashMap<String, Root>,
    members: HashMap<u32, Member>,
    groups: HashMap<u32, String>,
    processes: HashMap<u32, Seen>,
    listed: Option<Instant>,
    /// Owners of sockets that the last list did not have: they ended, and a program they started
    /// still holds the socket.
    gone: HashSet<u32>,
    /// Orphans whose environment named no scope, by when they started, so each is read once.
    strangers: HashMap<u32, u64>,
    open: HashMap<Key, (Bypass, Instant)>,
    /// Connections a process of a tab accepted, which stay so after it stops listening.
    accepted: HashSet<Key>,
}

impl Tracker {
    pub fn watch(&mut self, scope: String, pid: u32, token: String) {
        // Its process may be newer than the last list.
        self.listed = None;
        self.roots.insert(scope, Root { pid, token });
    }

    /// Forgets a scope and returns its connections still open.
    pub fn unwatch(&mut self, scope: &str) -> Vec<(Bypass, Instant)> {
        self.roots.remove(scope);
        self.members.retain(|_, member| member.scope != scope);
        self.groups.retain(|_, of| of != scope);
        self.open
            .extract_if(|_, (bypass, _)| bypass.scope == scope)
            .map(|(_, item)| item)
            .collect()
    }

    pub fn idle(&self) -> bool {
        self.roots.is_empty()
    }

    pub fn open(&self) -> impl Iterator<Item = u64> {
        self.open.values().map(|(bypass, _)| bypass.conn)
    }

    /// The processes that belong to a scope, as of the last list.
    pub fn members(&self) -> HashSet<u32> {
        self.members.keys().copied().collect()
    }

    /// Whether the last list is too old to say whose these sockets are: one that could count
    /// belongs to a process it did not have, or is new and would be reported. The id of a tab's
    /// process that ended since may be another program's by now.
    pub fn needs_list(&mut self, sockets: &[Socket]) -> bool {
        let unknown: HashSet<u32> = sockets
            .iter()
            .filter(|s| leaves_machine(s) && !self.processes.contains_key(&s.pid))
            .map(|s| s.pid)
            .collect();
        let news = !unknown.is_subset(&self.gone);
        self.gone = unknown;
        news || sockets.iter().any(|s| {
            let key = (s.protocol, s.local, s.remote);
            self.members.contains_key(&s.pid)
                && leaves_machine(s)
                && !self.open.contains_key(&key)
                && !self.accepted.contains(&key)
        })
    }

    /// Takes in a list of the machine's processes.
    pub fn follow(&mut self, processes: &[Process]) {
        let by_pid: HashMap<u32, &Process> = processes.iter().map(|p| (p.pid, p)).collect();
        // A process cannot have started before its parent. If the one with the parent's id did
        // start later, the parent has ended and its id was used again.
        let parent = |p: &Process| {
            by_pid
                .get(&p.parent)
                .filter(|parent| parent.pid != p.pid && parent.started <= p.started)
        };
        let before = std::mem::take(&mut self.members);
        for (&pid, member) in &before {
            if by_pid
                .get(&pid)
                .is_some_and(|p| p.started == member.started)
            {
                self.join(by_pid[&pid], member.scope.clone());
            }
        }
        let roots: Vec<(u32, String)> = self
            .roots
            .iter()
            .map(|(scope, root)| (root.pid, scope.clone()))
            .collect();
        for (pid, scope) in roots {
            if let Some(p) = by_pid.get(&pid) {
                self.join(p, scope);
            }
        }
        // Each round reaches one generation further down.
        loop {
            let found: Vec<(&Process, String)> = processes
                .iter()
                .filter(|p| !self.members.contains_key(&p.pid))
                .filter_map(|p| {
                    let by_parent = match parent(p) {
                        Some(parent) => self.members.get(&parent.pid),
                        // Ended since the last list: whoever it was then.
                        None => before.get(&p.parent).filter(|m| m.started <= p.started),
                    };
                    by_parent
                        .map(|member| &member.scope)
                        .or_else(|| self.groups.get(&p.group?))
                        .map(|scope| (p, scope.clone()))
                })
                .collect();
            if found.is_empty() {
                break;
            }
            for (p, scope) in found {
                self.join(p, scope);
            }
        }
        let groups: HashSet<u32> = processes.iter().filter_map(|p| p.group).collect();
        self.groups.retain(|group, _| groups.contains(group));
        self.strangers
            .retain(|pid, started| by_pid.get(pid).is_some_and(|p| p.started == *started));
        self.processes = processes
            .iter()
            .map(|p| {
                let seen = Seen {
                    started: p.started,
                    name: p.name.clone(),
                    parent: parent(p).map(|parent| parent.pid),
                };
                (p.pid, seen)
            })
            .collect();
        self.listed = Some(Instant::now());
    }

    fn join(&mut self, p: &Process, scope: String) {
        if let Some(group) = p.group {
            self.groups.insert(group, scope.clone());
        }
        let started = p.started;
        self.members.insert(p.pid, Member { scope, started });
    }

    /// The programs above a process, the outermost first, without the tab's code-server.
    fn parents(&self, pid: u32, scope: &str) -> Vec<String> {
        let root = self.roots.get(scope).map(|root| root.pid);
        let mut names = Vec::new();
        let mut at = self.processes.get(&pid).and_then(|p| p.parent);
        while let Some(pid) = at.filter(|pid| Some(*pid) != root && names.len() < PARENTS) {
            // One above an orphan that was told by its environment is not the tab's.
            let Some(seen) = self
                .processes
                .get(&pid)
                .filter(|_| self.members.contains_key(&pid))
            else {
                break;
            };
            names.push(seen.name.clone());
            at = seen.parent;
        }
        names.reverse();
        names
    }

    /// Compares the sockets with the last ones: the connections around the core that are new, and
    /// those that ended. `environment` reads the environment a process started with, and `detail`
    /// what else there is to say about a new one.
    pub fn compare(
        &mut self,
        sockets: &[Socket],
        mut number: impl FnMut() -> u64,
        environment: impl Fn(u32) -> Option<String>,
        detail: impl Fn(&Socket) -> Detail,
    ) -> (Vec<Bypass>, Vec<(Bypass, Instant)>) {
        let listening: HashSet<u16> = sockets
            .iter()
            .filter(|s| s.listening)
            .map(|s| s.local.port())
            .collect();
        let mut present = HashSet::new();
        let mut opened = Vec::new();
        for socket in sockets.iter().filter(|s| leaves_machine(s)) {
            let key = (socket.protocol, socket.local, socket.remote);
            if !present.insert(key) || self.open.contains_key(&key) || self.accepted.contains(&key)
            {
                continue;
            }
            let Some(scope) = self.scope_of(socket.pid, &environment) else {
                // Its owner may be known at the next look, or another process may share it.
                present.remove(&key);
                continue;
            };
            if socket.protocol == Protocol::Tcp && listening.contains(&socket.local.port()) {
                self.accepted.insert(key);
                continue;
            }
            let bypass = Bypass {
                conn: number(),
                parents: self.parents(socket.pid, &scope),
                detail: detail(socket),
                scope,
                process: self
                    .processes
                    .get(&socket.pid)
                    .map(|p| p.name.clone())
                    .unwrap_or_default(),
                protocol: socket.protocol,
                remote: socket.remote,
            };
            opened.push(bypass.clone());
            self.open.insert(key, (bypass, Instant::now()));
        }
        self.accepted.retain(|key| present.contains(key));
        let ended = self
            .open
            .extract_if(|key, _| !present.contains(key))
            .map(|(_, item)| item)
            .collect();
        (opened, ended)
    }

    /// The scope a process belongs to. Where a parent ended before a list named it, such as what
    /// `cmd /c start` leaves behind, the token in the environment of the process it started tells
    /// the scope, for that process and everything below it.
    fn scope_of(
        &mut self,
        pid: u32,
        environment: impl Fn(u32) -> Option<String>,
    ) -> Option<String> {
        if let Some(member) = self.members.get(&pid) {
            return Some(member.scope.clone());
        }
        let first = self
            .roots
            .values()
            .filter_map(|root| self.members.get(&root.pid))
            .map(|root| root.started)
            .min()?;
        // Up to the one without a parent. What started before every tab belongs to none.
        let mut line = vec![pid];
        let (orphan, started) = loop {
            let at = line[line.len() - 1];
            let seen = self.processes.get(&at).filter(|p| p.started >= first)?;
            match seen.parent {
                Some(parent) if line.contains(&parent) => return None,
                Some(parent) => line.push(parent),
                None => break (at, seen.started),
            }
        };
        if self.strangers.contains_key(&orphan) {
            return None;
        }
        let variables = environment(orphan).unwrap_or_default();
        let scope = self
            .roots
            .iter()
            .find(|(_, root)| variables.contains(&root.token))
            .map(|(scope, _)| scope.clone());
        let Some(scope) = scope else {
            self.strangers.insert(orphan, started);
            return None;
        };
        for pid in line {
            let started = self.processes[&pid].started;
            let scope = scope.clone();
            self.members.insert(pid, Member { scope, started });
        }
        Some(scope)
    }
}

/// The names the core resolved, by address: the last one for each.
#[derive(Default)]
pub struct Names {
    names: HashMap<IpAddr, (u64, String)>,
    count: u64,
}

impl Names {
    const MOST: usize = 4096;

    pub fn add(&mut self, name: &str, addresses: &[IpAddr]) {
        if name.parse::<IpAddr>().is_ok() {
            return;
        }
        for address in addresses {
            self.count += 1;
            self.names
                .insert(address.to_canonical(), (self.count, name.to_owned()));
        }
        if self.names.len() > Self::MOST {
            // The older half at once, so that this stays rare.
            let before = self.count - Self::MOST as u64 / 2;
            self.names.retain(|_, (at, _)| *at > before);
        }
    }

    pub fn of(&self, address: IpAddr) -> Option<String> {
        self.names.get(&address).map(|(_, name)| name.clone())
    }
}

/// Whether the socket reaches another machine, as far as the OS says. A connection to one of this
/// machine's own addresses has that address at both ends.
fn leaves_machine(socket: &Socket) -> bool {
    let local = socket.local.ip().to_canonical();
    if socket.listening || local.is_loopback() {
        return false;
    }
    match socket.remote {
        Some(remote) => {
            let ip = remote.ip().to_canonical();
            !ip.is_loopback() && !ip.is_unspecified() && remote.port() != 0 && ip != local
        }
        None => socket.protocol == Protocol::Udp,
    }
}

/// The address without its IPv4-in-IPv6 form or its zone, as rules and records write it.
fn plain(address: SocketAddr) -> SocketAddr {
    SocketAddr::new(address.ip().to_canonical(), address.port())
}

fn event(name: &str, bypass: &Bypass) -> Value {
    let remote = bypass.remote.map(plain);
    json!({
        "event": name, "conn": bypass.conn, "scope": bypass.scope, "process": bypass.process,
        "protocol": match bypass.protocol { Protocol::Tcp => "tcp", Protocol::Udp => "udp" },
        "host": remote.map(|r: SocketAddr| IpAddr::to_string(&r.ip())),
        "port": remote.map(|r| r.port()),
        "parents": bypass.parents, "command": bypass.detail.command, "sameAs": bypass.detail.same_as,
    })
}

pub fn opened(bypass: &Bypass) -> Value {
    event("bypassOpened", bypass)
}

pub fn ended((bypass, since): &(Bypass, Instant)) -> Value {
    let mut value = event("bypassEnded", bypass);
    value["ms"] = json!(since.elapsed().as_millis() as u64);
    value
}

/// Looks at an interval while a scope is watched. Says when it cannot, and when it can again.
pub(crate) async fn watch_loop(core: Weak<Core>) {
    let mut tick = tokio::time::interval(INTERVAL);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut working = true;
    loop {
        tick.tick().await;
        let Some(core) = core.upgrade() else { return };
        if core.bypasses.lock().unwrap().idle() {
            continue;
        }
        let scanned = std::sync::Arc::clone(&core);
        let looked = match tokio::task::spawn_blocking(move || look(&scanned)).await {
            Ok(looked) => looked.map_err(|e| e.to_string()),
            Err(panicked) => Err(panicked.to_string()),
        };
        if looked.is_ok() != working {
            working = looked.is_ok();
            core.emit(json!({ "event": "bypassWatch", "ok": working, "error": looked.err() }));
        }
    }
}

fn look(core: &Core) -> std::io::Result<()> {
    let list = || -> std::io::Result<()> {
        let processes = machine::processes()?;
        core.bypasses.lock().unwrap().follow(&processes);
        Ok(())
    };
    let listed = core.bypasses.lock().unwrap().listed;
    let due = listed.is_none_or(|at| at.elapsed() >= machine::LIST_EVERY);
    if due {
        list()?;
    }
    let members = core.bypasses.lock().unwrap().members();
    let sockets = machine::sockets(&members)?;
    let unknown = core.bypasses.lock().unwrap().needs_list(&sockets);
    if unknown && !due {
        list()?;
    }
    // Reported under the lock, so a scope that closes now cannot end a connection before it opens.
    let mut tracker = core.bypasses.lock().unwrap();
    let detail = |socket: &Socket| Detail {
        command: machine::command(socket.pid)
            .map(|line| command::shown(&line))
            .filter(|line| !line.is_empty()),
        same_as: socket
            .remote
            .and_then(|to| core.names.lock().unwrap().of(plain(to).ip())),
    };
    let (new, gone) = tracker.compare(&sockets, || core.number(), machine::environment, detail);
    new.iter().for_each(|bypass| core.emit(opened(bypass)));
    gone.iter().for_each(|item| core.emit(ended(item)));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "tab-token";

    fn process(pid: u32, parent: u32, started: u64) -> Process {
        Process {
            pid,
            parent,
            group: None,
            started,
            name: format!("p{pid}"),
        }
    }

    fn tcp(pid: u32, local: &str, remote: &str) -> Socket {
        Socket {
            pid,
            protocol: Protocol::Tcp,
            local: local.parse().unwrap(),
            remote: Some(remote.parse().unwrap()),
            listening: false,
        }
    }

    fn none(_: &Socket) -> Detail {
        Detail::default()
    }

    /// Follows a list and compares the sockets, with no environment to read.
    fn scopes(tracker: &mut Tracker, processes: &[Process], sockets: &[Socket]) -> Vec<String> {
        tracker.follow(processes);
        let (opened, _) = tracker.compare(sockets, || 1, |_| None, none);
        opened.into_iter().map(|b| b.scope).collect()
    }

    #[test]
    fn two_tabs_with_the_same_program_are_told_apart_by_their_processes() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, "token-a".into());
        tracker.watch("b".into(), 20, "token-b".into());
        // Listed children first: the order of the list does not matter.
        let machine = [
            process(12, 11, 7),
            process(11, 10, 6),
            process(21, 20, 6),
            process(10, 1, 5),
            process(20, 1, 5),
            process(1, 0, 1),
            process(30, 1, 9),
        ];
        tracker.follow(&machine);
        let sockets = [
            tcp(12, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(21, "10.0.0.2:5002", "203.0.113.5:443"),
            tcp(30, "10.0.0.2:5003", "203.0.113.5:443"),
        ];
        let (opened, ended) = tracker.compare(&sockets, || 1, |_| None, none);
        let found: Vec<_> = opened
            .iter()
            .map(|b| (b.scope.as_str(), b.process.as_str()))
            .collect();
        assert_eq!(found, [("a", "p12"), ("b", "p21")]);
        assert!(ended.is_empty());
        // Still open: not reported again. Gone: ended once.
        let (opened, ended) = tracker.compare(&sockets[1..], || 1, |_| None, none);
        assert!(opened.is_empty());
        assert_eq!(ended.len(), 1);
        assert_eq!(ended[0].0.scope, "a");
        assert_eq!(tracker.unwatch("b").len(), 1);
        assert!(tracker.open().next().is_none());
    }

    #[test]
    fn what_stays_on_this_machine_or_came_in_is_left_out() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        let machine = [process(10, 1, 5)];
        let listener = Socket {
            pid: 10,
            protocol: Protocol::Tcp,
            local: "0.0.0.0:3000".parse().unwrap(),
            remote: None,
            listening: true,
        };
        let came_in = tcp(10, "10.0.0.2:3000", "10.0.0.9:50000");
        let local_udp = Socket {
            pid: 10,
            protocol: Protocol::Udp,
            local: "127.0.0.1:5353".parse().unwrap(),
            remote: None,
            listening: false,
        };
        let sockets = [
            listener,
            came_in.clone(),
            tcp(10, "127.0.0.1:5001", "127.0.0.2:8080"),
            tcp(10, "[::ffff:127.0.0.1]:5001", "[::ffff:127.0.0.1]:8080"),
            tcp(10, "[::1]:5001", "[::1]:8080"),
            // One of this machine's own addresses.
            tcp(10, "10.0.0.2:5002", "10.0.0.2:8080"),
            local_udp,
        ];
        assert!(scopes(&mut tracker, &machine, &sockets).is_empty());
        // The server stopped listening; the connection it accepted is still not one it made.
        assert!(scopes(&mut tracker, &machine, &[came_in]).is_empty());
    }

    #[test]
    fn a_process_is_followed_after_its_parent_ended() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        let sockets = [tcp(12, "10.0.0.2:5001", "203.0.113.5:443")];
        assert!(scopes(&mut tracker, &[process(10, 1, 5), process(11, 10, 6)], &[]).is_empty());
        // 11 started 12 and ended between two lists.
        let machine = [process(10, 1, 5), process(12, 11, 7)];
        assert_eq!(scopes(&mut tracker, &machine, &sockets), ["a"]);
        // And 12 stays the tab's while it runs.
        let later = [tcp(12, "10.0.0.2:5009", "203.0.113.5:443")];
        assert_eq!(scopes(&mut tracker, &machine, &later), ["a"]);
    }

    #[test]
    fn a_process_id_used_again_does_not_join_a_tab() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        tracker.follow(&[process(10, 1, 5), process(11, 10, 6)]);
        // 11 is another program now, and so is what it started. 13 is older than the tab's 11.
        let machine = [
            process(10, 1, 5),
            process(1, 0, 1),
            process(11, 1, 8),
            process(12, 11, 9),
            process(13, 10, 2),
        ];
        let sockets = [
            tcp(11, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(12, "10.0.0.2:5002", "203.0.113.5:443"),
            tcp(13, "10.0.0.2:5003", "203.0.113.5:443"),
        ];
        assert!(scopes(&mut tracker, &machine, &sockets).is_empty());
    }

    #[test]
    fn an_orphan_no_list_followed_is_told_by_its_token_or_its_group() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        // The parents of 12 to 14 came and went unseen. 12 started before the tab.
        let machine = [
            process(10, 1, 5),
            process(12, 90, 3),
            process(13, 91, 7),
            process(14, 92, 7),
            process(15, 13, 8),
        ];
        let sockets = [
            tcp(12, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(13, "10.0.0.2:5002", "203.0.113.5:443"),
            tcp(14, "10.0.0.2:5003", "203.0.113.5:443"),
        ];
        let read = std::cell::RefCell::new(Vec::new());
        let environment = |pid| {
            read.borrow_mut().push(pid);
            (pid == 13).then(|| format!("HTTPS_PROXY=http://wt:{TOKEN}@127.0.0.2:1\0"))
        };
        for look in 0..2 {
            tracker.follow(&machine);
            let (opened, _) = tracker.compare(&sockets, || 1, environment, none);
            assert_eq!(opened.len(), 1 - look);
        }
        // Read once each, and never one that cannot be the tab's.
        assert_eq!(*read.borrow(), [13, 14]);
        // What it starts from now on is the tab's too.
        let child = [tcp(15, "10.0.0.2:5004", "203.0.113.5:443")];
        assert_eq!(scopes(&mut tracker, &machine, &child), ["a"]);

        // A tool under such an orphan is found though the orphan itself has no connection. One
        // under a program from before the tab is not even looked at.
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        let machine = [
            process(10, 1, 5),
            process(12, 90, 3),
            process(13, 91, 7),
            process(15, 13, 8),
            process(16, 15, 9),
            process(17, 12, 9),
        ];
        read.borrow_mut().clear();
        tracker.follow(&machine);
        let sockets = [
            tcp(16, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(17, "10.0.0.2:5002", "203.0.113.5:443"),
        ];
        let (opened, _) = tracker.compare(&sockets, || 1, environment, none);
        assert_eq!(opened.len(), 1);
        assert_eq!(
            (opened[0].scope.as_str(), opened[0].process.as_str()),
            ("a", "p16")
        );
        assert_eq!(*read.borrow(), [13]);

        // macOS gives an orphan to launchd, but it keeps its group.
        let grouped = |pid, parent, started, group| Process {
            group: Some(group),
            ..process(pid, parent, started)
        };
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        let machine = [
            grouped(1, 0, 1, 1),
            grouped(10, 1, 5, 10),
            grouped(12, 1, 7, 10),
            grouped(13, 1, 7, 13),
        ];
        let sockets = [
            tcp(12, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(13, "10.0.0.2:5002", "203.0.113.5:443"),
        ];
        assert_eq!(scopes(&mut tracker, &machine, &sockets), ["a"]);
    }

    #[test]
    fn a_new_owner_of_a_socket_asks_for_the_list_once() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        tracker.follow(&[process(10, 1, 5)]);
        let sockets = [tcp(12, "10.0.0.2:5001", "203.0.113.5:443")];
        assert!(tracker.needs_list(&sockets));
        assert!(!tracker.needs_list(&sockets));
        assert!(!tracker.needs_list(&[tcp(13, "127.0.0.1:1", "127.0.0.1:2")]));
    }

    #[test]
    fn a_tabs_new_connection_is_judged_with_a_new_list() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        tracker.follow(&[process(10, 1, 5), process(11, 10, 6)]);
        let sockets = [tcp(11, "10.0.0.2:5001", "203.0.113.5:443")];
        assert!(tracker.needs_list(&sockets));
        // 11 ended after the last list, and its id is another program's.
        let reused = [process(1, 0, 1), process(10, 1, 5), process(11, 1, 9)];
        assert!(scopes(&mut tracker, &reused, &sockets).is_empty());
        // Once reported, a connection asks for no list again.
        let own = [tcp(10, "10.0.0.2:5002", "203.0.113.5:443")];
        assert_eq!(scopes(&mut tracker, &reused, &own), ["a"]);
        assert!(!tracker.needs_list(&own));
    }

    #[test]
    fn a_connection_names_the_programs_above_it_inside_the_tab() {
        let mut tracker = Tracker::default();
        tracker.watch("a".into(), 10, TOKEN.into());
        // 1 and the code-server, 10, are not named, and only the nearest three are.
        let machine: Vec<_> = [1, 10, 11, 12, 13, 14, 15]
            .windows(2)
            .map(|w| process(w[1], w[0], w[1].into()))
            // An orphan known by its token, below something that is not the tab's.
            .chain([process(1, 0, 1), process(20, 90, 20), process(21, 20, 21)])
            .collect();
        tracker.follow(&machine);
        let sockets = [
            tcp(10, "10.0.0.2:5001", "203.0.113.5:443"),
            tcp(12, "10.0.0.2:5002", "203.0.113.5:443"),
            tcp(15, "10.0.0.2:5003", "203.0.113.5:443"),
            tcp(21, "10.0.0.2:5004", "203.0.113.5:443"),
        ];
        let environment = |pid| (pid == 20).then(|| TOKEN.to_string());
        let detail = |socket: &Socket| Detail {
            command: Some(format!("p{} now", socket.pid)),
            same_as: None,
        };
        let (opened, _) = tracker.compare(&sockets, || 1, environment, detail);
        let found: Vec<_> = opened.iter().map(|b| b.parents.join(" ")).collect();
        assert_eq!(found, ["", "p11", "p12 p13 p14", "p20"]);
        assert_eq!(opened[2].detail.command.as_deref(), Some("p15 now"));
        // The end of a connection says the same, also once its process is gone.
        let (_, ended) = tracker.compare(&[], || 1, |_| None, none);
        assert_eq!(ended.len(), 4);
        assert!(ended.iter().all(|(b, _)| opened.contains(b)));
    }

    #[test]
    fn an_address_has_the_last_name_the_core_resolved_to_it() {
        let mut names = Names::default();
        let ip = |text: &str| text.parse::<IpAddr>().unwrap();
        names.add("a.example", &[ip("203.0.113.5"), ip("2001:db8::5")]);
        names.add("b.example", &[ip("::ffff:203.0.113.5")]);
        names.add("203.0.113.6", &[ip("203.0.113.6")]);
        assert_eq!(names.of(ip("203.0.113.5")).as_deref(), Some("b.example"));
        assert_eq!(names.of(ip("2001:db8::5")).as_deref(), Some("a.example"));
        assert_eq!(names.of(ip("203.0.113.6")), None);
        for i in 0..10_000u32 {
            names.add("many.example", &[IpAddr::from(i.to_be_bytes())]);
        }
        assert!(names.names.len() <= Names::MOST);
        assert_eq!(names.of(ip("203.0.113.5")), None);
        assert!(names.of(IpAddr::from(9_999u32.to_be_bytes())).is_some());
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn the_os_tells_both_ends_of_a_tcp_connection_and_its_owner() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (_server, _) = listener.accept().unwrap();
        let (from, to) = (client.local_addr().unwrap(), client.peer_addr().unwrap());

        let pid = std::process::id();
        let sockets = machine::sockets(&HashSet::from([pid])).unwrap();
        let row = |local, remote| {
            let found = sockets
                .iter()
                .find(|s| s.protocol == Protocol::Tcp && s.local == local && s.remote == remote);
            found.map(|s| (s.pid, s.listening))
        };
        assert_eq!(row(from, Some(to)), Some((pid, false)));
        assert_eq!(row(to, Some(from)), Some((pid, false)));
        assert_eq!(row(to, None), Some((pid, true)));
    }

    #[test]
    fn an_event_names_the_process_and_the_plain_address() {
        let mut bypass = Bypass {
            conn: 7,
            scope: "a".into(),
            process: "sync.exe".into(),
            protocol: Protocol::Tcp,
            remote: Some("[::ffff:203.0.113.5]:443".parse().unwrap()),
            parents: vec!["bash.exe".into()],
            detail: Detail {
                command: Some("sync.exe now".into()),
                same_as: Some("example.com".into()),
            },
        };
        assert_eq!(
            opened(&bypass),
            json!({ "event": "bypassOpened", "conn": 7, "scope": "a", "process": "sync.exe",
                "protocol": "tcp", "host": "203.0.113.5", "port": 443, "parents": ["bash.exe"],
                "command": "sync.exe now", "sameAs": "example.com" })
        );
        bypass.protocol = Protocol::Udp;
        bypass.remote = None;
        let value = ended(&(bypass, Instant::now()));
        assert_eq!(
            (&value["protocol"], &value["host"]),
            (&json!("udp"), &Value::Null)
        );
        assert!(value["ms"].is_u64());
    }
}
