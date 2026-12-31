//! The one spelling a request's path is judged and sent in.
//!
//! A path can be written many ways: `/v1/refunds`, `/x/../v1/refunds` and
//! `/v1/refund%73` all reach the same endpoint. The HTTP client that sends the
//! request resolves some of these and the service resolves others, so a path
//! matched as written could miss the endpoint the call ends up on.
//!
//! What services disagree on is not settled here, because rewriting it could
//! change the call: letter case, repeated and trailing slashes, an encoded
//! slash, an escape inside an escape. Rules that restrict match all of those
//! spellings instead ([`path_matches_loosely`](crate::path_matches_loosely)).

use std::borrow::Cow;

/// `path_and_query` with its path as it will be sent: every escape that needs
/// none decoded (RFC 3986, 6.2.2.2), then resolved by the URL parser that
/// builds the upstream call (dot segments, `\` as `/`). The query is kept as
/// written: a client may have signed it. Borrows when there is nothing to
/// change, which is almost every request.
///
/// A path pattern a person wrote is settled the same way where it is loaded,
/// so both sides of a match use one spelling.
pub fn settled(path_and_query: &str) -> Cow<'_, str> {
    let (path, query) = match path_and_query.find('?') {
        Some(at) => path_and_query.split_at(at),
        None => (path_and_query, ""),
    };
    // `OPTIONS *` has no path to settle.
    if !path.starts_with('/') || is_settled(path) {
        return Cow::Borrowed(path_and_query);
    }
    // The host is a stand-in: only the path is read back.
    match settled_url(&format!("http://h{path}")) {
        Some(url) if url.path() != path => Cow::Owned(format!("{}{query}", url.path())),
        _ => Cow::Borrowed(path_and_query),
    }
}

/// `url` parsed, with its path [`settled`]. Parsing it first would resolve the
/// dot segments before an escape that writes one (`%2%65`) is decoded, and
/// read another path than the one a request for `url` is judged on. `None`
/// when `url` is no address.
pub fn settled_url(url: &str) -> Option<reqwest::Url> {
    let (address, rest) = url.split_at(url.find(['?', '#']).unwrap_or(url.len()));
    reqwest::Url::parse(&format!("{}{rest}", decode_unreserved(address))).ok()
}

/// Whether the path holds only bytes neither step of [`settled`] changes.
fn is_settled(path: &str) -> bool {
    !path.contains("/.")
        && path.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'/' | b'-'
                        | b'_'
                        | b'.'
                        | b'~'
                        | b':'
                        | b'@'
                        | b'+'
                        | b','
                        | b'='
                        | b'$'
                        | b'*'
                )
        })
}

/// Decode the escapes of letters, digits, `-`, `.`, `_` and `~`, which mean
/// the same written plainly.
fn decode_unreserved(path: &str) -> String {
    decode(path, |b| {
        b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~')
    })
}

/// `path` as the most lenient services read it: every escape decoded however
/// deep it is nested, control characters dropped, letters in lower case. An
/// encoded slash or backslash becomes `%2f`, for the caller to read both ways.
/// An encoded `*` or `?` is kept, because it is not the wildcard or the query
/// it would turn into.
pub(crate) fn read_leniently(path: &str) -> String {
    let mut read = decode(path, |b| {
        b.is_ascii() && !matches!(b, b'/' | b'\\' | b'*' | b'?')
    });
    read.make_ascii_lowercase();
    read.replace("%5c", "%2f")
}

/// Decode the escapes of the ASCII bytes `plain` takes, and drop the ones of
/// control characters among them. Each decoded byte is read again with the
/// bytes before it, so a nested escape (`%7%33` is `%73`, which is `s`) leaves
/// none behind.
fn decode(path: &str, plain: fn(u8) -> bool) -> String {
    let mut out: Vec<u8> = Vec::with_capacity(path.len());
    for byte in path.bytes() {
        out.push(byte);
        while let [.., b'%', high, low] = out[..] {
            let Some(decoded) = escaped(high, low).filter(|b| plain(*b)) else {
                break;
            };
            out.truncate(out.len() - 3);
            if !decoded.is_ascii_control() {
                out.push(decoded);
            }
        }
    }
    // Only ASCII was replaced, by ASCII, so this is still UTF-8.
    String::from_utf8(out).unwrap_or_else(|_| path.to_string())
}

/// The byte `%{high}{low}` stands for.
fn escaped(high: u8, low: u8) -> Option<u8> {
    let digit = |b: u8| char::from(b).to_digit(16);
    u8::try_from(digit(high)? * 16 + digit(low)?).ok()
}

/// Whether some service could still find a dot segment in a settled path. The
/// plain ones are resolved, so any left is hidden: next to an encoded slash
/// (`/a%2F..%2Fb`), encoded twice (`/a/%252e%252e/b`), or with a parameter
/// (`/a/..;/b`). Some services resolve it and others keep it, so it could
/// leave the path a rule or a key was matched on.
pub fn hides_dot_segment(path_and_query: &str) -> bool {
    let path = path_and_query.split('?').next().unwrap_or(path_and_query);
    path.contains(['%', ';'])
        && read_leniently(path)
            .replace("%2f", "/")
            .split('/')
            .any(|segment| matches!(segment.split(';').next(), Some("." | "..")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ordinary_path_is_kept_as_written() {
        for path in [
            "/",
            "/v1/refunds",
            "/v1/refunds/",
            "/V1//Refunds",
            "/v1/models/x:predict",
            "/repos/acme/web/contents/.github/workflows/ci.yml",
            "/.well-known/openid-configuration",
            "/files/a..b/c.",
            "/projects/acme%2Fweb/issues",
            "/files/a%20b%3Ac",
            "/https://example.com/a?b=/../c",
            "/v1/x?next=%2e%2e%2F&sig=a%7Eb",
        ] {
            assert!(
                matches!(settled(path), Cow::Borrowed(p) if p == path),
                "{path}"
            );
        }
        assert_eq!(settled("*"), "*");
    }

    #[test]
    fn every_spelling_of_one_path_settles_to_it() {
        for path in [
            "/x/../v1/refunds",
            "/x/%2e%2e/v1/refunds",
            "/x/.%2E/v1/refunds",
            "/x\\..\\v1\\refunds",
            "/../../v1/refunds",
            "/./v1/%2e/refunds",
            "/v1/refund%73",
            "/%76%31/%72efunds",
            // An escape inside an escape.
            "/v1/refund%7%33",
            "/x/%2%65%2%65/v1/refunds",
        ] {
            assert_eq!(settled(path), "/v1/refunds", "{path}");
        }
        assert_eq!(settled("/x/../v1/refunds?a=%2e%2e"), "/v1/refunds?a=%2e%2e");
        assert_eq!(settled("/v1/refunds/.."), "/v1/");
    }

    /// The upstream call is built by the same parser, so a settled path goes
    /// out byte for byte, and settling it again changes nothing.
    #[test]
    fn a_settled_path_is_sent_as_it_is() {
        const PIECES: [&str; 20] = [
            "/", "/", "..", ".", "%2e", "%2E", "%", "2", "e", "7", "3", "\\", "%2F", "%5c", "a",
            "%61", "\"", "{", "é", "%25",
        ];
        let mut seed = 7_usize;
        for _ in 0..20_000 {
            let mut path = String::from("/");
            for _ in 0..8 {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345) % 2_147_483_648;
                path.push_str(PIECES[(seed >> 8) % PIECES.len()]);
            }
            let once = settled(&path).into_owned();
            assert_eq!(settled(&once), once, "{path}");
            let sent = reqwest::Url::parse(&format!("https://api.example.com{once}")).unwrap();
            assert_eq!(sent.path(), once, "{path}");
            let named = settled_url(&format!("https://api.example.com{path}")).unwrap();
            assert_eq!(named.path(), once, "{path}");
        }
    }

    /// The short way out of [`settled`] never skips a byte the URL parser
    /// would change.
    #[test]
    fn a_byte_taken_as_settled_is_one_the_parser_keeps() {
        for byte in 0x21..0x7f_u8 {
            let path = format!("/a{}b", char::from(byte));
            if is_settled(&path) {
                let url = reqwest::Url::parse(&format!("http://h{path}")).unwrap();
                assert_eq!(url.path(), path);
            }
        }
    }

    #[test]
    fn a_dot_segment_behind_an_encoded_slash_is_hidden() {
        for path in [
            "/a%2F..%2Fb",
            "/mcp/..%2ftoken",
            "/mcp/x%5C..%5Ctoken",
            "/v1%2F.%2Frefunds",
            "/v1/a%2F%2e%2e",
            "/v1/x/%252e%252e/refunds",
            "/v1/x/%25252e./refunds",
            "/v1/x%252F..%252Frefunds",
            "/v1/x/.%09./refunds",
            "/v1/x/..;/refunds",
            "/v1/x/%2e%2e;a=b%2Frefunds",
        ] {
            assert!(hides_dot_segment(&settled(path)), "{path}");
        }
        for path in [
            "/a/../b",
            "/projects/acme%2Fweb",
            "/o/a%2F.hidden%2Fb..c",
            "/https%3A%2F%2Fexample.com%2F.well-known",
            "/o/a%252Fb%252F.hidden",
            "/v1/50%25..60%25",
            "/v1/a;v=1..2/b",
            "/v1/x?path=a%2F..%2Fb",
        ] {
            assert!(!hides_dot_segment(&settled(path)), "{path}");
        }
    }
}
