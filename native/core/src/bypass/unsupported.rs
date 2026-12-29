//! A platform whose processes and sockets the core does not read yet.

use std::collections::HashSet;
use std::io;
use std::time::Duration;

use super::{Process, Socket};

pub const SUPPORTED: bool = false;
pub const LIST_EVERY: Duration = Duration::ZERO;

pub fn processes() -> io::Result<Vec<Process>> {
    Err(io::ErrorKind::Unsupported.into())
}

pub fn sockets(_pids: &HashSet<u32>) -> io::Result<Vec<Socket>> {
    Err(io::ErrorKind::Unsupported.into())
}

pub fn environment(_pid: u32) -> Option<String> {
    None
}

pub fn command(_pid: u32) -> Option<Vec<String>> {
    None
}
