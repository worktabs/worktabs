//! Copying bytes both ways between the client and the destination.
//!
//! Not `copy_bidirectional`: the relay needs an idle timeout that counts silence in both
//! directions, a bound on each write so a stalled peer cannot hold the connection, byte counts
//! that include partial writes, and half-close that passes one side's FIN on while the other
//! direction keeps flowing (gRPC and similar send their request, half-close, then read).

use std::io::ErrorKind;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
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
    /// The rules changed and now deny the connection, so the core closed it.
    Policy,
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
            End::Policy => ("closed", Some("policy_changed")),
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

/// One direction: read from `from`, write to `to`, pass the FIN on. Each direction runs as its
/// own future, so a write blocked on one side never stops the other side from being read: an
/// origin that answers before it has read the whole upload would otherwise deadlock with us.
async fn pump<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    from: &mut R,
    to: &mut W,
    write_timeout: Duration,
    count: &AtomicU64,
    last: &AtomicU64,
    start: Instant,
    from_client: bool,
) -> Result<(), End> {
    let mut buf = vec![0u8; BUF];
    loop {
        let n = match from.read(&mut buf).await {
            Ok(0) => {
                return to
                    .shutdown()
                    .await
                    .map_err(|e| classify(e.kind(), !from_client));
            }
            Ok(n) => n,
            Err(e) => return Err(classify(e.kind(), from_client)),
        };
        last.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
        match timeout(write_timeout, to.write_all(&buf[..n])).await {
            // write_all does not say how much of a failed write went out, so a failed write
            // counts nothing; a finished one counts all of it.
            Ok(Ok(())) => {
                count.fetch_add(n as u64, Ordering::Relaxed);
            }
            Ok(Err(e)) => return Err(classify(e.kind(), !from_client)),
            Err(_) => return Err(End::WriteTimeout),
        }
        last.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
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
    let (cr, cw) = client.into_split();
    let (ur, uw) = upstream.into_split();
    relay_halves(
        (cr, cw),
        (ur, uw),
        idle,
        write_timeout,
        live,
        end_on_upstream_eof,
    )
    .await
}

/// The relay over any stream halves, so tests can use in-memory pipes with tiny buffers.
pub(crate) async fn relay_halves<CR, CW, UR, UW>(
    (mut cr, mut cw): (CR, CW),
    (mut ur, mut uw): (UR, UW),
    idle: Duration,
    write_timeout: Duration,
    live: &Live,
    end_on_upstream_eof: bool,
) -> End
where
    CR: AsyncRead + Unpin,
    CW: AsyncWrite + Unpin,
    UR: AsyncRead + Unpin,
    UW: AsyncWrite + Unpin,
{
    // Idle means silence in both directions, so both pumps stamp one shared clock.
    let start = Instant::now();
    let last = AtomicU64::new(0);
    let end = {
        let up = pump(
            &mut cr,
            &mut uw,
            write_timeout,
            &live.up,
            &last,
            start,
            true,
        );
        let down = pump(
            &mut ur,
            &mut cw,
            write_timeout,
            &live.down,
            &last,
            start,
            false,
        );
        tokio::pin!(up, down);
        let (mut up_done, mut down_done) = (false, false);
        loop {
            if up_done && down_done {
                break End::BothEof;
            }
            let deadline = start + Duration::from_millis(last.load(Ordering::Relaxed)) + idle;
            tokio::select! {
                // Activity may have moved the deadline while we slept: look again before ending.
                _ = tokio::time::sleep_until(deadline) => {
                    let now = start + Duration::from_millis(last.load(Ordering::Relaxed)) + idle;
                    if Instant::now() >= now { break End::Idle }
                }
                r = &mut up, if !up_done => match r {
                    Ok(()) => up_done = true,
                    Err(e) => break e,
                },
                r = &mut down, if !down_done => match r {
                    Ok(()) if end_on_upstream_eof => break End::BothEof,
                    Ok(()) => down_done = true,
                    Err(e) => break e,
                },
            }
        }
    };
    let _ = cw.shutdown().await;
    let _ = uw.shutdown().await;
    end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn both_directions_move_while_one_write_is_blocked() {
        // An origin that sends its whole answer before reading the upload. With 1 KiB pipes,
        // a relay that stops reading one side while a write to the other is blocked deadlocks
        // and ends in write_timeout; independent directions finish.
        const SIZE: usize = 1 << 20;
        let (client, client_side) = tokio::io::duplex(1024);
        let (origin_side, origin) = tokio::io::duplex(1024);
        let live = Live::default();
        let relay = relay_halves(
            tokio::io::split(client_side),
            tokio::io::split(origin_side),
            Duration::from_secs(30),
            Duration::from_secs(2),
            &live,
            false,
        );
        let origin_task = async move {
            let (mut r, mut w) = tokio::io::split(origin);
            w.write_all(&vec![b'd'; SIZE]).await.unwrap();
            w.shutdown().await.unwrap();
            let mut got = Vec::new();
            r.read_to_end(&mut got).await.unwrap();
            got.len()
        };
        let client_task = async move {
            let (mut r, mut w) = tokio::io::split(client);
            let send = async {
                w.write_all(&vec![b'u'; SIZE]).await.unwrap();
                w.shutdown().await.unwrap();
            };
            let mut got = Vec::new();
            let (_, n) = tokio::join!(send, r.read_to_end(&mut got));
            n.unwrap()
        };
        let (end, up, down) = tokio::join!(relay, origin_task, client_task);
        assert_eq!(end, End::BothEof);
        assert_eq!((up, down), (SIZE, SIZE));
        assert_eq!(live.up.load(Ordering::Relaxed), SIZE as u64);
        assert_eq!(live.down.load(Ordering::Relaxed), SIZE as u64);
    }
}
