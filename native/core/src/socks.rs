//! The SOCKS5 CONNECT subset (RFC 1928), for tools that only speak `ALL_PROXY=socks5h://`.
//!
//! The scope token rides in the proxy URL as it does for HTTP and arrives by username/password
//! authentication (RFC 1929). A wrong one fails that step, as the RFC asks. A client that
//! offers no authentication gets through the handshake so its destination can be recorded, and
//! is then refused before anything is connected. BIND and UDP ASSOCIATE are refused.

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::auth::Token;

pub const REP_OK: u8 = 0x00;
pub const REP_FAILURE: u8 = 0x01;
pub const REP_NOT_ALLOWED: u8 = 0x02;
pub const REP_HOST_UNREACHABLE: u8 = 0x04;
pub const REP_COMMAND: u8 = 0x07;
pub const REP_ADDRESS_TYPE: u8 = 0x08;

pub struct Request {
    pub host: String,
    pub port: u16,
    /// `Valid`, or `Missing` for a client that offered no authentication: the caller refuses
    /// it. A wrong token never gets this far.
    pub token: Token,
}

pub enum Refused {
    /// The reply was already sent; the connection should be recorded as rejected.
    Rejected(&'static str),
    Io(std::io::Error),
}

impl From<std::io::Error> for Refused {
    fn from(e: std::io::Error) -> Self {
        Refused::Io(e)
    }
}

pub async fn handshake(s: &mut TcpStream, expected: &str) -> Result<Request, Refused> {
    let mut head = [0u8; 2];
    s.read_exact(&mut head).await?;
    let mut methods = vec![0u8; head[1] as usize];
    s.read_exact(&mut methods).await?;
    let token = if methods.contains(&0x02) {
        s.write_all(&[0x05, 0x02]).await?;
        let credential = read_credentials(s).await?;
        if Token::check(expected, Some(&credential)) != Token::Valid {
            s.write_all(&[0x01, 0x01]).await?;
            return Err(Refused::Rejected("token_invalid"));
        }
        s.write_all(&[0x01, 0x00]).await?;
        Token::Valid
    } else if methods.contains(&0x00) {
        s.write_all(&[0x05, 0x00]).await?;
        Token::Missing
    } else {
        s.write_all(&[0x05, 0xFF]).await?;
        return Err(Refused::Rejected("socks_unsupported"));
    };
    let mut req = [0u8; 4];
    s.read_exact(&mut req).await?;
    let [ver, cmd, rsv, atyp] = req;
    if ver != 0x05 || rsv != 0x00 {
        reply(s, REP_FAILURE).await?;
        return Err(Refused::Rejected("request_parse_error"));
    }
    // Read the whole address before refusing anything: closing with unread bytes makes the OS
    // send RST, which can drop the refusal before the client reads it.
    let host = match atyp {
        0x01 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            std::net::Ipv4Addr::from(a).to_string()
        }
        0x04 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            std::net::Ipv6Addr::from(a).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await?;
            let mut name = vec![0u8; len[0] as usize];
            s.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| std::io::Error::other("bad name"))?
        }
        _ => {
            reply(s, REP_ADDRESS_TYPE).await?;
            return Err(Refused::Rejected("request_parse_error"));
        }
    };
    let mut port = [0u8; 2];
    s.read_exact(&mut port).await?;
    if cmd != 0x01 {
        reply(s, REP_COMMAND).await?;
        return Err(Refused::Rejected("socks_unsupported"));
    }
    Ok(Request {
        host,
        port: u16::from_be_bytes(port),
        token,
    })
}

async fn read_credentials(s: &mut TcpStream) -> std::io::Result<String> {
    let mut ver = [0u8; 2];
    s.read_exact(&mut ver).await?;
    let mut user = vec![0u8; ver[1] as usize];
    s.read_exact(&mut user).await?;
    let mut plen = [0u8; 1];
    s.read_exact(&mut plen).await?;
    let mut pass = vec![0u8; plen[0] as usize];
    s.read_exact(&mut pass).await?;
    let pass = String::from_utf8_lossy(&pass).into_owned();
    Ok(if pass.is_empty() {
        String::from_utf8_lossy(&user).into_owned()
    } else {
        pass
    })
}

pub async fn reply(s: &mut TcpStream, rep: u8) -> std::io::Result<()> {
    s.write_all(&[0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await
}
