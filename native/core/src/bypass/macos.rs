//! The processes and sockets of macOS, through libproc. It shows a user their own processes
//! only, so what runs through `sudo` is not seen.

use std::collections::HashSet;
use std::ffi::{c_int, c_void};
use std::io;
use std::mem::{size_of, zeroed};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::ptr::null_mut;
use std::time::Duration;

use super::{Process, Protocol, Socket};

pub const SUPPORTED: bool = true;

/// Sockets are asked for process by process, so a new one has to be listed first.
pub const LIST_EVERY: Duration = Duration::ZERO;

// From <sys/proc_info.h>, where libc has none.
const PROC_PIDFDSOCKETINFO: c_int = 3;
const SOCKINFO_IN: c_int = 1;
const SOCKINFO_TCP: c_int = 2;
const INI_IPV4: u8 = 1;
const TCPS_LISTEN: c_int = 1;
const TCPS_SYN_RECEIVED: c_int = 3;
const TCPS_TIME_WAIT: c_int = 10;

/// `struct in_sockinfo`. Ports are in network order in the low half; an IPv4 address is in the
/// last four bytes of its field.
#[repr(C)]
#[derive(Clone, Copy)]
struct InSockInfo {
    foreign_port: c_int,
    local_port: c_int,
    generation: u64,
    flags: u32,
    flow: u32,
    version: u8,
    ttl: u8,
    reserved: u32,
    foreign: [u8; 16],
    local: [u8; 16],
    v4: u8,
    v6: [c_int; 3],
}

/// `struct socket_fdinfo`, with what is not used here left as space.
#[repr(C)]
#[derive(Clone, Copy)]
struct SocketFdInfo {
    file: [u64; 3],
    stat: [u64; 17],
    socket: u64,
    control: u64,
    kind: c_int,
    protocol: c_int,
    family: c_int,
    options: [u8; 20],
    buffers: [u8; 48],
    info: c_int,
    reserved: u32,
    internet: InSockInfo,
    /// Only for TCP.
    tcp_state: c_int,
    rest: [u8; 444],
}

const _: () = assert!(size_of::<InSockInfo>() == 80 && size_of::<SocketFdInfo>() == 792);

/// Calls `ask` with a buffer that grows until the answer leaves room, since the list can grow
/// between two calls. `ask` returns the bytes it wrote, or how many it needs without a buffer.
fn list<T: Copy>(ask: impl Fn(*mut c_void, c_int) -> c_int) -> io::Result<Vec<T>> {
    let mut room = ask(null_mut(), 0).max(0) as usize / size_of::<T>() + 32;
    loop {
        let mut items: Vec<T> = Vec::with_capacity(room);
        let bytes = ask(items.as_mut_ptr().cast(), (room * size_of::<T>()) as c_int);
        if bytes <= 0 {
            return Err(io::Error::last_os_error());
        }
        let count = bytes as usize / size_of::<T>();
        if count < room {
            // SAFETY: the OS filled `count` items, within the capacity.
            unsafe { items.set_len(count) };
            return Ok(items);
        }
        room *= 2;
    }
}

pub fn processes() -> io::Result<Vec<Process>> {
    // SAFETY: the buffer is as long as it is said to be.
    let pids: Vec<c_int> = list(|buffer, size| unsafe { libc::proc_listpids(1, 0, buffer, size) })?;
    Ok(pids.into_iter().filter_map(process).collect())
}

/// One process, or nothing when it ended or belongs to another user.
fn process(pid: c_int) -> Option<Process> {
    // SAFETY: a structure of numbers, filled by the OS up to its size.
    let info = unsafe {
        let mut info: libc::proc_bsdinfo = zeroed();
        let size = size_of::<libc::proc_bsdinfo>() as c_int;
        let read = libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast(), size);
        (read == size).then_some(info)?
    };
    let name = text(&info.pbi_name);
    Some(Process {
        pid: info.pbi_pid,
        parent: info.pbi_ppid,
        group: Some(info.pbi_pgid),
        started: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
        name: if name.is_empty() {
            text(&info.pbi_comm)
        } else {
            name
        },
    })
}

fn text(chars: &[libc::c_char]) -> String {
    let bytes: Vec<u8> = chars
        .iter()
        .take_while(|&&c| c != 0)
        .map(|&c| c as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The sockets of the given processes. One that ended meanwhile has none.
pub fn sockets(pids: &HashSet<u32>) -> io::Result<Vec<Socket>> {
    let mut found = Vec::new();
    for &pid in pids {
        // SAFETY: the buffer is as long as it is said to be.
        let files = list(|buffer, size| unsafe {
            libc::proc_pidinfo(pid as c_int, libc::PROC_PIDLISTFDS, 0, buffer, size)
        });
        let files: Vec<libc::proc_fdinfo> = files.unwrap_or_default();
        found.extend(
            files
                .iter()
                .filter(|file| file.proc_fdtype == libc::PROX_FDTYPE_SOCKET as u32)
                .filter_map(|file| socket(pid, file.proc_fd)),
        );
    }
    Ok(found)
}

fn socket(pid: u32, fd: i32) -> Option<Socket> {
    // SAFETY: a structure of numbers, filled by the OS up to its size.
    let info = unsafe {
        let mut info: SocketFdInfo = zeroed();
        let size = size_of::<SocketFdInfo>() as c_int;
        let read = libc::proc_pidfdinfo(
            pid as c_int,
            fd,
            PROC_PIDFDSOCKETINFO,
            (&raw mut info).cast(),
            size,
        );
        (read == size).then_some(info)?
    };
    let internet = &info.internet;
    let local = address(internet, &internet.local, internet.local_port);
    let remote = address(internet, &internet.foreign, internet.foreign_port);
    match info.info {
        SOCKINFO_TCP => {
            let listening = info.tcp_state == TCPS_LISTEN;
            // Not one that is closed, that someone is still making to this machine, or that is over.
            let state = info.tcp_state;
            if state < TCPS_LISTEN || state == TCPS_SYN_RECEIVED || state >= TCPS_TIME_WAIT {
                return None;
            }
            Some(Socket {
                pid,
                protocol: Protocol::Tcp,
                local,
                remote: (!listening).then_some(remote),
                listening,
            })
        }
        SOCKINFO_IN if info.kind == libc::SOCK_DGRAM && info.protocol == libc::IPPROTO_UDP => {
            Some(Socket {
                pid,
                protocol: Protocol::Udp,
                local,
                // Known once the program connected the socket to a peer.
                remote: (remote.port() != 0).then_some(remote),
                listening: false,
            })
        }
        _ => None,
    }
}

fn address(info: &InSockInfo, bytes: &[u8; 16], port: c_int) -> SocketAddr {
    let ip = if info.version & INI_IPV4 != 0 {
        Ipv4Addr::new(bytes[12], bytes[13], bytes[14], bytes[15]).into()
    } else {
        Ipv6Addr::from(*bytes).into()
    };
    SocketAddr::new(ip, u16::from_be(port as u16))
}

/// The arguments a process of this user started with, as one line.
pub fn command(pid: u32) -> Option<String> {
    let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as c_int];
    // More than macOS lets arguments and environment take together (ARG_MAX).
    let mut bytes = vec![0u8; 1024 * 1024 + 4096];
    let mut size = bytes.len();
    // SAFETY: the buffer is as long as it is said to be, and nothing is set.
    let status = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            name.len() as u32,
            bytes.as_mut_ptr().cast(),
            &mut size,
            null_mut(),
            0,
        )
    };
    if status != 0 {
        return None;
    }
    bytes.truncate(size);
    // Their number, the program's path, zeros up to an aligned place, then the arguments. The
    // environment follows and is not looked at.
    let (count, rest) = bytes.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let path = rest.iter().position(|&b| b == 0)?;
    let start = path + rest[path..].iter().position(|&b| b != 0)?;
    let arguments: Vec<String> = rest[start..]
        .split(|&b| b == 0)
        .take(count)
        .map(|argument| {
            let text = String::from_utf8_lossy(argument).into_owned();
            match (
                text.is_empty() || text.contains(char::is_whitespace),
                text.contains('"'),
            ) {
                (false, _) => text,
                (true, false) => format!("\"{text}\""),
                (true, true) => format!("'{text}'"),
            }
        })
        .collect();
    Some(arguments.join(" "))
}

/// Not read here: what a program leaves behind keeps its process group.
pub fn environment(_pid: u32) -> Option<String> {
    None
}
