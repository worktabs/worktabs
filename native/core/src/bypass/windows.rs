//! The processes and sockets of Windows, all of which any user may list.

use std::collections::HashSet;
use std::ffi::c_void;
use std::io;
use std::mem::{offset_of, size_of};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::ptr::null_mut;
use std::time::Duration;

use windows_sys::Wdk::System::SystemInformation::{
    NtQuerySystemInformation, SystemProcessInformation,
};
use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, STATUS_INFO_LENGTH_MISMATCH, UNICODE_STRING,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, GetExtendedUdpTable, MIB_TCP_STATE_CLOSED, MIB_TCP_STATE_DELETE_TCB,
    MIB_TCP_STATE_LISTEN, MIB_TCP_STATE_SYN_RCVD, MIB_TCP_STATE_TIME_WAIT, MIB_TCP6ROW_OWNER_PID,
    MIB_TCPROW_OWNER_PID, MIB_UDP6ROW_OWNER_PID, MIB_UDPROW_OWNER_PID, TCP_TABLE_OWNER_PID_ALL,
    UDP_TABLE_OWNER_PID,
};
use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PEB, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
    RTL_USER_PROCESS_PARAMETERS,
};
use windows_sys::Win32::System::WindowsProgramming::SYSTEM_PROCESS_INFORMATION;

use super::command::split;
use super::{Process, Protocol, Socket};

pub const SUPPORTED: bool = true;

/// The list names every thread too and takes several milliseconds, more than the sockets. Those
/// name any process, so one that is new is noticed there, and this only keeps the list fresh.
pub const LIST_EVERY: Duration = Duration::from_secs(2);

/// Within SYSTEM_PROCESS_INFORMATION, whose documented form calls it reserved.
const CREATE_TIME: usize = 32;
/// Within RTL_USER_PROCESS_PARAMETERS on 64-bit Windows, likewise.
const ENVIRONMENT: usize = 0x80;
const ENVIRONMENT_SIZE: usize = 0x3f0;
/// More than Windows lets an environment made with CreateProcess hold in practice.
const ENVIRONMENT_MOST: usize = 4 * 1024 * 1024;

/// Memory the OS fills with structures, aligned for any of them.
struct Buffer {
    words: Vec<u64>,
    len: usize,
}

impl Buffer {
    fn new(bytes: usize) -> Self {
        let words = vec![0; bytes.div_ceil(8)];
        let len = words.len() * 8;
        Buffer { words, len }
    }

    fn pointer(&mut self) -> *mut c_void {
        self.words.as_mut_ptr().cast()
    }

    /// A copy of the `T` at a byte offset, or nothing past the end.
    fn read<T: Copy>(&self, offset: usize) -> Option<T> {
        let end = offset.checked_add(size_of::<T>())?;
        // SAFETY: the bytes are inside the buffer, and every T read here is plain numbers and
        // pointers that are not followed.
        (end <= self.len).then(|| unsafe {
            self.words
                .as_ptr()
                .cast::<u8>()
                .add(offset)
                .cast::<T>()
                .read_unaligned()
        })
    }
}

pub fn processes() -> io::Result<Vec<Process>> {
    let mut size = 1024 * 1024;
    let buffer = loop {
        let mut buffer = Buffer::new(size);
        let mut needed = 0;
        // SAFETY: the buffer is as long as it is said to be.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.pointer(),
                buffer.len as u32,
                &mut needed,
            )
        };
        if status == 0 {
            break buffer;
        }
        if status != STATUS_INFO_LENGTH_MISMATCH || size > 256 * 1024 * 1024 {
            return Err(io::Error::other(format!(
                "process list: status {status:#x}"
            )));
        }
        // Processes can start before the next try.
        size = (needed as usize).max(size) * 3 / 2;
    };
    let base = buffer.words.as_ptr() as usize;
    let mut found = Vec::new();
    let mut offset = 0;
    while let Some(entry) = buffer.read::<SYSTEM_PROCESS_INFORMATION>(offset) {
        let started: i64 = buffer.read(offset + CREATE_TIME).unwrap_or(0);
        found.push(Process {
            pid: entry.UniqueProcessId as usize as u32,
            parent: entry.Reserved2 as usize as u32,
            group: None,
            started: started as u64,
            // The name's text is in the same buffer.
            name: (entry.ImageName.Buffer as usize)
                .checked_sub(base)
                .map(|at| text(&buffer, at, entry.ImageName.Length as usize / 2))
                .unwrap_or_default(),
        });
        if entry.NextEntryOffset == 0 {
            break;
        }
        offset += entry.NextEntryOffset as usize;
    }
    Ok(found)
}

fn text(buffer: &Buffer, offset: usize, units: usize) -> String {
    let units: Vec<u16> = (0..units)
        .map_while(|i| buffer.read(offset + i * 2))
        .collect();
    String::from_utf16_lossy(&units)
}

/// Every socket on the machine: a process that belongs to no tab yet may turn out to.
pub fn sockets(_pids: &HashSet<u32>) -> io::Result<Vec<Socket>> {
    let mut found = Vec::new();
    rows(tcp, AF_INET, |row: MIB_TCPROW_OWNER_PID| {
        let local = v4(row.dwLocalAddr, row.dwLocalPort);
        let remote = v4(row.dwRemoteAddr, row.dwRemotePort);
        found.extend(tcp_socket(row.dwState, row.dwOwningPid, local, remote));
    })?;
    rows(tcp, AF_INET6, |row: MIB_TCP6ROW_OWNER_PID| {
        let local = v6(row.ucLocalAddr, row.dwLocalPort);
        let remote = v6(row.ucRemoteAddr, row.dwRemotePort);
        found.extend(tcp_socket(row.dwState, row.dwOwningPid, local, remote));
    })?;
    rows(udp, AF_INET, |row: MIB_UDPROW_OWNER_PID| {
        found.push(udp_socket(
            row.dwOwningPid,
            v4(row.dwLocalAddr, row.dwLocalPort),
        ));
    })?;
    rows(udp, AF_INET6, |row: MIB_UDP6ROW_OWNER_PID| {
        found.push(udp_socket(
            row.dwOwningPid,
            v6(row.ucLocalAddr, row.dwLocalPort),
        ));
    })?;
    Ok(found)
}

/// A TCP row, unless it is a connection someone is still making to this machine or one that is
/// over, which has no owner any more.
fn tcp_socket(state: u32, pid: u32, local: SocketAddr, remote: SocketAddr) -> Option<Socket> {
    let state = state as i32;
    if matches!(
        state,
        MIB_TCP_STATE_CLOSED
            | MIB_TCP_STATE_SYN_RCVD
            | MIB_TCP_STATE_TIME_WAIT
            | MIB_TCP_STATE_DELETE_TCB
    ) {
        return None;
    }
    let listening = state == MIB_TCP_STATE_LISTEN;
    Some(Socket {
        pid,
        protocol: Protocol::Tcp,
        local,
        remote: (!listening).then_some(remote),
        listening,
    })
}

/// Windows does not say where a UDP socket sends.
fn udp_socket(pid: u32, local: SocketAddr) -> Socket {
    Socket {
        pid,
        protocol: Protocol::Udp,
        local,
        remote: None,
        listening: false,
    }
}

fn v4(address: u32, port: u32) -> SocketAddr {
    SocketAddr::new(Ipv4Addr::from(address.to_ne_bytes()).into(), order(port))
}

fn v6(address: [u8; 16], port: u32) -> SocketAddr {
    SocketAddr::new(Ipv6Addr::from(address).into(), order(port))
}

/// A port as the tables keep it: network order in the low half.
fn order(port: u32) -> u16 {
    u16::from_be(port as u16)
}

type Table = fn(*mut c_void, &mut u32, u16) -> u32;

fn tcp(buffer: *mut c_void, size: &mut u32, family: u16) -> u32 {
    // SAFETY: `rows` passes a buffer of `size` bytes, or none with a size of 0.
    unsafe { GetExtendedTcpTable(buffer, size, 0, family.into(), TCP_TABLE_OWNER_PID_ALL, 0) }
}

fn udp(buffer: *mut c_void, size: &mut u32, family: u16) -> u32 {
    // SAFETY: as above.
    unsafe { GetExtendedUdpTable(buffer, size, 0, family.into(), UDP_TABLE_OWNER_PID, 0) }
}

/// Reads a table: a count, then that many rows.
fn rows<T: Copy>(table: Table, family: u16, mut each: impl FnMut(T)) -> io::Result<()> {
    let mut size = 0;
    table(null_mut(), &mut size, family);
    // It can grow between two calls.
    for _ in 0..8 {
        size = size * 5 / 4 + 1024;
        let mut buffer = Buffer::new(size as usize);
        size = buffer.len as u32;
        match table(buffer.pointer(), &mut size, family) {
            0 => {
                let count: u32 = buffer.read(0).unwrap_or(0);
                // The rows are made of 32-bit fields, so the first follows the count at once.
                (0..count as usize)
                    .map_while(|i| buffer.read(size_of::<u32>() + i * size_of::<T>()))
                    .for_each(&mut each);
                return Ok(());
            }
            ERROR_INSUFFICIENT_BUFFER => {}
            code => return Err(io::Error::from_raw_os_error(code as i32)),
        }
    }
    Err(io::Error::from_raw_os_error(
        ERROR_INSUFFICIENT_BUFFER as i32,
    ))
}

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is ours and closed once.
        unsafe { CloseHandle(self.0) };
    }
}

impl Handle {
    /// The `T` at an address of the process.
    fn read<T: Copy + Default>(&self, address: usize) -> Option<T> {
        let mut value = T::default();
        // SAFETY: at most size_of::<T>() bytes are written into `value`, plain numbers.
        let done = unsafe {
            ReadProcessMemory(
                self.0,
                address as *const c_void,
                (&raw mut value).cast(),
                size_of::<T>(),
                null_mut(),
            )
        };
        (done != 0).then_some(value)
    }

    /// The text of `size` bytes at an address of the process.
    fn text(&self, address: usize, size: usize) -> Option<String> {
        let mut units = vec![0u16; size / 2];
        // SAFETY: the buffer is as long as it is said to be.
        let done = unsafe {
            ReadProcessMemory(
                self.0,
                address as *const c_void,
                units.as_mut_ptr().cast(),
                units.len() * 2,
                null_mut(),
            )
        };
        (done != 0).then(|| String::from_utf16_lossy(&units))
    }
}

/// A process of this user and where the parameters it started with are, as VS Code reads the
/// command lines of a terminal's processes. Nothing for one this user may not read.
fn parameters(pid: u32) -> Option<(Handle, usize)> {
    // SAFETY: a plain call; a null handle is checked.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid) };
    let process = Handle((!handle.is_null()).then_some(handle)?);
    let mut basic = PROCESS_BASIC_INFORMATION::default();
    // SAFETY: the buffer is `basic` and its size.
    let status = unsafe {
        NtQueryInformationProcess(
            process.0,
            ProcessBasicInformation,
            (&raw mut basic).cast(),
            size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            null_mut(),
        )
    };
    if status != 0 {
        return None;
    }
    let parameters =
        process.read(basic.PebBaseAddress as usize + offset_of!(PEB, ProcessParameters))?;
    Some((process, parameters))
}

/// The variables a process started with.
pub fn environment(pid: u32) -> Option<String> {
    let (process, parameters) = parameters(pid)?;
    let address: usize = process.read(parameters + ENVIRONMENT)?;
    let size: usize = process.read(parameters + ENVIRONMENT_SIZE)?;
    if size > ENVIRONMENT_MOST {
        return None;
    }
    process.text(address, size)
}

/// The arguments a process of this user started with, the program first.
pub fn command(pid: u32) -> Option<Vec<String>> {
    let (process, parameters) = parameters(pid)?;
    let line = parameters + offset_of!(RTL_USER_PROCESS_PARAMETERS, CommandLine);
    let size: u16 = process.read(line + offset_of!(UNICODE_STRING, Length))?;
    let address: usize = process.read(line + offset_of!(UNICODE_STRING, Buffer))?;
    process.text(address, size.into()).map(|line| split(&line))
}
