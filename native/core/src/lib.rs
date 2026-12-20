//! Worktabs' native core (spike).
//!
//! One process runs per environment (the local machine, each WSL distribution, each SSH host)
//! and serves every worktree there. The app talks to it with one JSON object per line on stdin
//! and stdout. Each worktree gets a loopback listener of its own ("scope"), and the code-server
//! the app starts for that worktree gets the listener in its proxy variables. Every connection
//! is therefore tied to the worktree that launched the process, not to whichever tab is in front.
//!
//! The proxy core is adapted from wslproxy: CONNECT, plain HTTP/1.x and SOCKS5 CONNECT on one
//! port, names resolved once and the same address connected, TLS never terminated, and records
//! kept to `host:port`. Rules are a placeholder until the policy evaluator moves here.

pub mod core;
pub mod net;
pub mod protocol;
pub mod proxy;
pub mod relay;
pub mod socks;
