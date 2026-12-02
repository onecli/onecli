//! PROXY protocol version 2: the client's address, written by a load
//! balancer in front of each connection.
//!
//! A load balancer that forwards TCP replaces the client's address with its
//! own. With `GATEWAY_PROXY_PROTOCOL=required` it sends a short binary
//! header first, and the gateway reads the client's address from it before
//! the first byte of the client's own protocol. A connection with no valid
//! header is closed with no answer.
//!
//! There is no optional mode: if a header were read only when present, a
//! client that connects directly could write its own and pick its address.
//!
//! The header (version 2 only, the binary form):
//!
//! ```text
//! 12 bytes  signature  \r\n\r\n\0\r\nQUIT\n
//!  1 byte   version (high 4 bits, must be 2) and command (low 4 bits)
//!  1 byte   address family (high 4 bits) and transport (low 4 bits)
//!  2 bytes  length of what follows, big endian
//!  n bytes  addresses, then optional fields (ignored)
//! ```

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use tokio::io::AsyncReadExt;

/// The fixed start of every version 2 header.
pub const SIGNATURE: [u8; 12] = *b"\r\n\r\n\0\r\nQUIT\n";

/// The fixed part: the signature, two bytes of version, command, family and
/// transport, and the two-byte length.
pub const PREFIX_LEN: usize = 16;

/// The most the gateway reads after the fixed part. The addresses take at
/// most 36 bytes. The rest leaves room for the optional fields a load
/// balancer adds (a connection id, a TLS note).
pub const MAX_BODY_LEN: usize = 512;

/// How long a connection may take to send its whole header.
pub const READ_TIMEOUT: Duration = Duration::from_secs(5);

/// The setting's name.
pub const SETTING: &str = "GATEWAY_PROXY_PROTOCOL";

/// Whether the gateway reads a header in front of each connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    /// Read nothing: the socket's peer is the client. The default.
    #[default]
    Off,
    /// Every connection must open with a valid header.
    Required,
}

impl Mode {
    /// Parse the setting. Unset or blank is `off`. Anything other than
    /// `required` or `off` is an error, so a typo cannot quietly turn the
    /// read off behind a load balancer that sends a header.
    pub fn parse(value: Option<&str>) -> Result<Self, String> {
        match value.map(str::trim) {
            None | Some("") => Ok(Self::Off),
            Some(v) if v.eq_ignore_ascii_case("off") => Ok(Self::Off),
            Some(v) if v.eq_ignore_ascii_case("required") => Ok(Self::Required),
            Some(other) => Err(format!(
                "{SETTING} must be `required` or `off`, not `{other}`"
            )),
        }
    }
}

/// Why a header was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeaderError {
    /// The first 12 bytes are not the version 2 signature.
    Signature,
    /// The version is not 2.
    Version(u8),
    /// The command is neither `LOCAL` (0) nor `PROXY` (1).
    Command(u8),
    /// The header says more follows than the gateway reads.
    TooLong(usize),
    /// A family or transport the gateway does not take (UDP, Unix sockets).
    Unsupported { family: u8, transport: u8 },
    /// The length is too short for the addresses its family names.
    ShortAddresses { family: u8, len: usize },
    /// The connection ended, or stayed silent, before the header was whole.
    Truncated,
}

impl std::fmt::Display for HeaderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Signature => write!(f, "no PROXY protocol v2 signature"),
            Self::Version(v) => write!(f, "PROXY protocol version {v}, not 2"),
            Self::Command(c) => write!(f, "unknown PROXY protocol command {c}"),
            Self::TooLong(n) => write!(f, "PROXY protocol header of {n} bytes, above the cap"),
            Self::Unsupported { family, transport } => write!(
                f,
                "PROXY protocol family {family} with transport {transport} is not taken"
            ),
            Self::ShortAddresses { family, len } => write!(
                f,
                "PROXY protocol family {family} needs more than {len} bytes"
            ),
            Self::Truncated => write!(f, "PROXY protocol header cut short"),
        }
    }
}

impl std::error::Error for HeaderError {}

/// What the fixed part says about the rest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Prefix {
    /// `true` for `PROXY` (addresses follow), `false` for `LOCAL` (a check
    /// from the load balancer itself: use the socket's peer).
    pub proxied: bool,
    family: u8,
    transport: u8,
    /// How many bytes follow the fixed part.
    pub body_len: usize,
}

/// Read the fixed 16 bytes.
pub fn parse_prefix(prefix: &[u8; PREFIX_LEN]) -> Result<Prefix, HeaderError> {
    if prefix[..12] != SIGNATURE {
        return Err(HeaderError::Signature);
    }
    let version = prefix[12] >> 4;
    if version != 2 {
        return Err(HeaderError::Version(version));
    }
    let proxied = match prefix[12] & 0x0f {
        0 => false,
        1 => true,
        other => return Err(HeaderError::Command(other)),
    };
    let body_len = usize::from(u16::from_be_bytes([prefix[14], prefix[15]]));
    if body_len > MAX_BODY_LEN {
        return Err(HeaderError::TooLong(body_len));
    }
    Ok(Prefix {
        proxied,
        family: prefix[13] >> 4,
        transport: prefix[13] & 0x0f,
        body_len,
    })
}

/// The client's address from the bytes after the fixed part. `None` for a
/// `LOCAL` header, whose addresses (if any) mean nothing.
pub fn parse_body(prefix: Prefix, body: &[u8]) -> Result<Option<SocketAddr>, HeaderError> {
    if !prefix.proxied {
        return Ok(None);
    }
    // Only stream transport: a gateway connection is always TCP.
    let (family, transport) = (prefix.family, prefix.transport);
    let unsupported = HeaderError::Unsupported { family, transport };
    if transport != 1 {
        return Err(unsupported);
    }
    let short = HeaderError::ShortAddresses {
        family,
        len: body.len(),
    };
    match family {
        // IPv4: source 4, destination 4, source port 2, destination port 2.
        1 => {
            let b = body.get(..12).ok_or(short)?;
            let ip = Ipv4Addr::new(b[0], b[1], b[2], b[3]);
            let port = u16::from_be_bytes([b[8], b[9]]);
            Ok(Some(SocketAddr::new(IpAddr::V4(ip), port)))
        }
        // IPv6: source 16, destination 16, source port 2, destination port 2.
        2 => {
            let b = body.get(..36).ok_or(short)?;
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&b[..16]);
            let port = u16::from_be_bytes([b[32], b[33]]);
            Ok(Some(SocketAddr::new(
                IpAddr::V6(Ipv6Addr::from(octets)),
                port,
            )))
        }
        _ => Err(unsupported),
    }
}

/// Parse a whole header held in memory: the fixed part and its body. For
/// tests and for callers that already hold the bytes.
pub fn parse(bytes: &[u8]) -> Result<Option<SocketAddr>, HeaderError> {
    let fixed: &[u8; PREFIX_LEN] = bytes
        .get(..PREFIX_LEN)
        .and_then(|b| b.try_into().ok())
        .ok_or(HeaderError::Truncated)?;
    let prefix = parse_prefix(fixed)?;
    let body = bytes
        .get(PREFIX_LEN..PREFIX_LEN + prefix.body_len)
        .ok_or(HeaderError::Truncated)?;
    parse_body(prefix, body)
}

/// Read one header off the front of a connection, within [`READ_TIMEOUT`],
/// and return the client's address. A `LOCAL` header gives `fallback` (the
/// socket's peer). Reads exactly the header's bytes, so the client's own
/// first byte is still unread after.
pub async fn read_client_addr<S>(
    stream: &mut S,
    fallback: SocketAddr,
) -> Result<SocketAddr, HeaderError>
where
    S: tokio::io::AsyncRead + Unpin,
{
    let read = async {
        let mut fixed = [0u8; PREFIX_LEN];
        stream
            .read_exact(&mut fixed)
            .await
            .map_err(|_| HeaderError::Truncated)?;
        let prefix = parse_prefix(&fixed)?;
        let mut body = [0u8; MAX_BODY_LEN];
        let body = &mut body[..prefix.body_len];
        stream
            .read_exact(body)
            .await
            .map_err(|_| HeaderError::Truncated)?;
        Ok(parse_body(prefix, body)?.unwrap_or(fallback))
    };
    tokio::time::timeout(READ_TIMEOUT, read)
        .await
        .unwrap_or(Err(HeaderError::Truncated))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `PROXY` header for `client`, with `extra` bytes of optional fields.
    fn header(client: SocketAddr, extra: usize) -> Vec<u8> {
        let mut out = SIGNATURE.to_vec();
        out.push(0x21);
        let mut body = Vec::new();
        match client {
            SocketAddr::V4(a) => {
                out.push(0x11);
                body.extend_from_slice(&a.ip().octets());
                body.extend_from_slice(&[10, 0, 0, 1]);
                body.extend_from_slice(&a.port().to_be_bytes());
                body.extend_from_slice(&10255u16.to_be_bytes());
            }
            SocketAddr::V6(a) => {
                out.push(0x21);
                body.extend_from_slice(&a.ip().octets());
                body.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
                body.extend_from_slice(&a.port().to_be_bytes());
                body.extend_from_slice(&10255u16.to_be_bytes());
            }
        }
        body.extend(std::iter::repeat_n(0xAB, extra));
        out.extend_from_slice(&u16::try_from(body.len()).unwrap().to_be_bytes());
        out.extend_from_slice(&body);
        out
    }

    const V4: &str = "203.0.113.7:51234";
    const V6: &str = "[2001:db8::42]:443";

    #[test]
    fn reads_an_ipv4_client() {
        let client: SocketAddr = V4.parse().unwrap();
        assert_eq!(parse(&header(client, 0)), Ok(Some(client)));
    }

    #[test]
    fn reads_an_ipv6_client() {
        let client: SocketAddr = V6.parse().unwrap();
        assert_eq!(parse(&header(client, 0)), Ok(Some(client)));
    }

    #[test]
    fn skips_the_optional_fields() {
        let client: SocketAddr = V4.parse().unwrap();
        assert_eq!(parse(&header(client, 100)), Ok(Some(client)));
    }

    #[test]
    fn a_local_header_names_no_client() {
        let mut bytes = SIGNATURE.to_vec();
        bytes.extend_from_slice(&[0x20, 0x00, 0x00, 0x00]);
        assert_eq!(parse(&bytes), Ok(None));
    }

    #[test]
    fn refuses_a_wrong_signature() {
        let mut bytes = header(V4.parse().unwrap(), 0);
        bytes[3] ^= 0xff;
        assert_eq!(parse(&bytes), Err(HeaderError::Signature));
        // The text form of version 1 is not taken either.
        assert_eq!(
            parse(b"PROXY TCP4 203.0.113.7 10.0.0.1 51234 10255\r\n"),
            Err(HeaderError::Signature)
        );
    }

    #[test]
    fn refuses_another_version_or_command() {
        let mut bytes = header(V4.parse().unwrap(), 0);
        bytes[12] = 0x11;
        assert_eq!(parse(&bytes), Err(HeaderError::Version(1)));
        bytes[12] = 0x22;
        assert_eq!(parse(&bytes), Err(HeaderError::Command(2)));
    }

    #[test]
    fn refuses_udp_unix_and_unspecified_for_proxy() {
        for byte in [0x12, 0x22, 0x31, 0x00] {
            let mut bytes = header(V4.parse().unwrap(), 30);
            bytes[13] = byte;
            assert!(
                matches!(parse(&bytes), Err(HeaderError::Unsupported { .. })),
                "family/transport {byte:#x}"
            );
        }
    }

    #[test]
    fn refuses_a_length_above_the_cap_before_reading_it() {
        let mut bytes = SIGNATURE.to_vec();
        bytes.push(0x21);
        bytes.push(0x11);
        bytes.extend_from_slice(&u16::try_from(MAX_BODY_LEN + 1).unwrap().to_be_bytes());
        assert_eq!(parse(&bytes), Err(HeaderError::TooLong(MAX_BODY_LEN + 1)));
        // At the cap it is taken.
        assert!(parse(&header(V4.parse().unwrap(), MAX_BODY_LEN - 12)).is_ok());
    }

    #[test]
    fn refuses_a_length_too_short_for_its_family() {
        let mut bytes = header(V6.parse().unwrap(), 0);
        bytes[15] = 20;
        bytes.truncate(PREFIX_LEN + 20);
        assert!(matches!(
            parse(&bytes),
            Err(HeaderError::ShortAddresses { family: 2, len: 20 })
        ));
    }

    #[test]
    fn every_cut_of_a_valid_header_is_refused_whole() {
        for client in [V4, V6] {
            let bytes = header(client.parse().unwrap(), 7);
            for cut in 0..bytes.len() {
                assert!(parse(&bytes[..cut]).is_err(), "{client} cut at {cut}");
            }
            assert!(parse(&bytes).is_ok());
        }
    }

    /// A small fixed-seed generator: the same bytes on every run, no new
    /// dependency.
    struct XorShift(u64);
    impl XorShift {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn byte(&mut self) -> u8 {
            self.next().to_le_bytes()[0]
        }
    }

    #[test]
    fn random_bytes_never_panic_and_are_never_an_address_without_the_signature() {
        let mut rng = XorShift(0x9E37_79B9_7F4A_7C15);
        for _ in 0..20_000 {
            let len = usize::from(rng.byte()) + usize::from(rng.byte());
            let bytes: Vec<u8> = (0..len).map(|_| rng.byte()).collect();
            let result = parse(&bytes);
            if bytes.get(..12) != Some(&SIGNATURE[..]) {
                assert!(result.is_err());
            }
        }
    }

    #[test]
    fn random_bodies_behind_a_good_prefix_never_panic() {
        let mut rng = XorShift(0xD1B5_4A32_D192_ED03);
        for _ in 0..20_000 {
            let mut bytes = SIGNATURE.to_vec();
            bytes.push(0x20 | (rng.byte() & 0x01));
            bytes.push(rng.byte());
            let declared = usize::from(rng.byte()) % (MAX_BODY_LEN + 64);
            bytes.extend_from_slice(&u16::try_from(declared).unwrap().to_be_bytes());
            let actual = usize::from(rng.byte()) % (declared + 8);
            bytes.extend((0..actual).map(|_| rng.byte()));
            let _ = parse(&bytes);
        }
    }

    #[test]
    fn the_setting_is_required_or_off_and_nothing_else() {
        assert_eq!(Mode::parse(None), Ok(Mode::Off));
        assert_eq!(Mode::parse(Some("")), Ok(Mode::Off));
        assert_eq!(Mode::parse(Some("off")), Ok(Mode::Off));
        assert_eq!(Mode::parse(Some("REQUIRED")), Ok(Mode::Required));
        for bad in ["optional", "on", "true", "1", "v2"] {
            assert!(Mode::parse(Some(bad)).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn reads_exactly_the_header_off_a_stream() {
        let client: SocketAddr = V4.parse().unwrap();
        let mut bytes = header(client, 5);
        bytes.extend_from_slice(b"GET / HTTP/1.1\r\n");
        let mut stream = std::io::Cursor::new(bytes);
        let fallback: SocketAddr = "10.0.0.9:1".parse().unwrap();
        assert_eq!(read_client_addr(&mut stream, fallback).await, Ok(client));
        let mut rest = String::new();
        stream.read_to_string(&mut rest).await.unwrap();
        assert_eq!(rest, "GET / HTTP/1.1\r\n");
    }

    #[tokio::test]
    async fn a_local_header_on_a_stream_gives_the_socket_peer() {
        let mut bytes = SIGNATURE.to_vec();
        bytes.extend_from_slice(&[0x20, 0x00, 0x00, 0x00]);
        let fallback: SocketAddr = "10.0.0.9:1".parse().unwrap();
        let mut stream = std::io::Cursor::new(bytes);
        assert_eq!(read_client_addr(&mut stream, fallback).await, Ok(fallback));
    }

    #[tokio::test]
    async fn a_stream_that_ends_early_is_truncated() {
        let bytes = header(V4.parse().unwrap(), 0);
        let mut stream = std::io::Cursor::new(bytes[..20].to_vec());
        let fallback: SocketAddr = "10.0.0.9:1".parse().unwrap();
        assert_eq!(
            read_client_addr(&mut stream, fallback).await,
            Err(HeaderError::Truncated)
        );
    }
}
