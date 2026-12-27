//! Worktabs' native core.
//!
//! One process runs per environment and serves every worktree there. This first version runs
//! on the local machine (Windows and macOS); WSL and SSH hosts come later. The app talks to it
//! with one JSON object per line on stdin and stdout. Each launch of a worktree gets a loopback
//! listener of its own ("scope") with a token, and the code-server the app starts for that
//! worktree gets both in its proxy variables. Every connection is therefore tied to the worktree
//! that launched the process, not to whichever tab is in front.
//!
//! The proxy is adapted from wslproxy and shares no code with it: CONNECT, plain HTTP/1.x and
//! SOCKS5 CONNECT on one port, names resolved once and the same address connected, TLS never
//! terminated, and records kept to `host:port`. Each connection is decided with the outbound rules
//! the app sends (`policy`, `gate`): blocked where its scope enforces, recorded where it does not.

pub mod auth;
pub mod bypass;
pub mod core;
pub mod gate;
pub mod history;
mod json;
pub mod net;
pub mod policy;
pub mod protocol;
pub mod proxy;
pub mod relay;
pub mod socks;
pub mod usage;
