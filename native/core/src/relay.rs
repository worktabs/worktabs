//! Copying bytes both ways between the client and the destination.
//!
//! Not `copy_bidirectional`: the relay needs an idle timeout that counts silence in both
//! directions, a bound on each write so a stalled peer cannot hold the connection, byte counts
//! that include partial writes, and half-close that passes one side's FIN on while the other
//! direction keeps flowing (gRPC and similar send their request, half-close, then read).

use std::io::ErrorKind;
use std::sync::atomic::Ordering;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{Instant, timeout};

use crate::core::Live;

const BUF: usize = 32 * 1024;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum End {
    /// Both sides finished normally.
    BothEof,
    Idle,
    ClientReset,
    UpstreamReset,
    WriteTimeout,
    Error,
}

impl End {
    /// The outcome and reason the app records. A peer resetting an established tunnel is a
    /// normal way for many clients to finish, so it is `closed`, not an error.
    pub fn outcome(self) -> (&'static str, Option<&'static str>) {
        match self {
            End::BothEof => ("ok", None),
            End::Idle => ("closed", Some("idle_timeout")),
            End::ClientReset => ("closed", Some("client_reset")),
            End::UpstreamReset => ("closed", Some("upstream_reset")),
            End::WriteTimeout => ("error", Some("write_timeout")),
            End::Error => ("error", Some("relay_error")),
        }
    }
}

fn classify(kind: ErrorKind, client_side: bool) -> End {
    match kind {
        ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe => {
            if client_side {
                End::ClientReset
            } else {
                End::UpstreamReset
            }
        }
        _ => End::Error,
    }
}

pub async fn relay(
    client: TcpStream,
    upstream: TcpStream,
    idle: Duration,
    write_timeout: Duration,
    live: &Live,
    // Plain HTTP is one request per connection: once the destination has answered and closed,
    // the exchange is over even if the client keeps its side open for reuse.
    end_on_upstream_eof: bool,
) -> End {
    let (mut cr, mut cw) = client.into_split();
    let (mut ur, mut uw) = upstream.into_split();
    let mut cbuf = vec![0u8; BUF];
    let mut ubuf = vec![0u8; BUF];
    let (mut client_eof, mut upstream_eof) = (false, false);
    let mut deadline = Instant::now() + idle;
    let end = loop {
        if client_eof && upstream_eof {
            break End::BothEof;
        }
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break End::Idle,
            r = cr.read(&mut cbuf), if !client_eof => match r {
                Ok(0) => {
                    client_eof = true;
                    if let Err(e) = uw.shutdown().await { break classify(e.kind(), false) }
                }
                Ok(n) => match timeout(write_timeout, uw.write_all(&cbuf[..n])).await {
                    // write_all does not say how much of a failed write went out, so a failed
                    // write counts nothing; a finished one counts all of it.
                    Ok(Ok(())) => { live.up.fetch_add(n as u64, Ordering::Relaxed); }
                    Ok(Err(e)) => break classify(e.kind(), false),
                    Err(_) => break End::WriteTimeout,
                },
                Err(e) => break classify(e.kind(), true),
            },
            r = ur.read(&mut ubuf), if !upstream_eof => match r {
                Ok(0) => {
                    upstream_eof = true;
                    if let Err(e) = cw.shutdown().await { break classify(e.kind(), true) }
                    if end_on_upstream_eof { break End::BothEof }
                }
                Ok(n) => match timeout(write_timeout, cw.write_all(&ubuf[..n])).await {
                    Ok(Ok(())) => { live.down.fetch_add(n as u64, Ordering::Relaxed); }
                    Ok(Err(e)) => break classify(e.kind(), true),
                    Err(_) => break End::WriteTimeout,
                },
                Err(e) => break classify(e.kind(), false),
            },
        }
        deadline = Instant::now() + idle;
    };
    let _ = cw.shutdown().await;
    let _ = uw.shutdown().await;
    end
}
