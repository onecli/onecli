//! What counts as a secret on an approval card, and how it is hidden. Both
//! approval surfaces mask by this one key list, so they can never disagree:
//!
//! - the readable card redacts parsed values ([`redact_value`]): secret-named
//!   keys become `***`, base64 blobs and long strings are elided;
//! - the raw request view masks the body text as sent ([`mask_secrets`]),
//!   which may be cut mid-value by the gateway's peek, so it scans text
//!   instead of parsing.
//!
//! A URL's query carries credentials under names no body would use
//! (`X-Amz-Signature`, `sig`, `code`): [`is_url_credential`] widens the
//! list for those. The card's query rows mask by it, and so does every URL
//! a text holds ([`mask_urls`]), whatever field it stands in: a webhook's
//! address in a body, a link in an email, the request's own address on a
//! log line. A text that is JSON itself, a string of a body as often, is
//! masked as one ([`mask_text`]).

use std::borrow::Cow;
use std::ops::Range;

use percent_encoding::percent_decode_str;
use serde::de::IgnoredAny;
use serde_json::Value;

/// Shown in place of a credential.
const MASK: &str = "***";

/// How deep a URL that is percent-encoded inside another one's query is
/// read (`?next=https%3A%2F%2F…`).
const MAX_URL_NESTING: u8 = 3;

/// Whether a JSON / form key names a secret (`password`, `client_secret`,
/// `api_key`, a 2FA key, a session cookie, …). A header-style or spaced
/// spelling (`X-Api-Key`, `api key`) names the same secret as its snake_case
/// one.
#[must_use]
pub fn is_sensitive_key(k: &str) -> bool {
    let k = k.to_ascii_lowercase().replace(['-', ' ', '.'], "_");
    // A PIN only as the whole name or its last word (`card_pin`): as a
    // fragment, `pin` is in `shipping`.
    k == "pin"
        || k.ends_with("_pin")
        || [
            "authorization",
            "password",
            "passwd",
            "secret",
            "token",
            "api_key",
            "apikey",
            "access_key",
            "accesskey",
            "private_key",
            "client_secret",
            "refresh_token",
            "twofactor",
            "two_factor",
            "cookie",
        ]
        .iter()
        .any(|p| k.contains(p))
}

/// Name fragments that mark a credential in a URL query on top of the secret
/// keys a body is masked by ([`is_sensitive_key`]): request signatures
/// (`sig`, `X-Amz-Signature`), `X-Amz-Credential`, embedded auth tokens
/// (`tempauth`, `authtoken`), OAuth `code`, and session handles that
/// authorize on their own (`session_id`, a resumable upload's `upload_id`).
const URL_CREDENTIAL_FRAGMENTS: [&str; 6] =
    ["sig", "auth", "code", "credential", "session", "upload_id"];

/// Whether a URL query parameter's name looks like it carries a credential.
///
/// Substring-matched on the decoded, lowercased name, so a provider's new
/// `*_token` or `*_secret` is covered the day it appears, and any name ending
/// in `key` is one (Google's and Trello's `key`, `x-api-key`, Azure API
/// Management's `subscription-key`).
/// Deliberately over-inclusive: masking a harmless `next_token` cursor or a
/// `sort_key` costs a little readability, a missed credential costs a leak.
#[must_use]
pub fn is_url_credential(name: &str) -> bool {
    let name = percent_decode_str(name)
        .decode_utf8_lossy()
        .to_ascii_lowercase();
    name.ends_with("key")
        || is_sensitive_key(&name)
        || URL_CREDENTIAL_FRAGMENTS.iter().any(|f| name.contains(f))
}

/// `text` with the credentials of every URL in it replaced by `***`: the
/// secret in front of a host (`https://name:secret@host`) and each pair of a
/// query or a fragment whose name marks one ([`is_url_credential`]). The
/// rest reads as it was. An address with no scheme (`/files?key=…`) counts
/// too. Borrowed when there is nothing to mask.
///
/// A URL ends at a space. One that starts right behind a quote or a tag
/// (`href="https://…"`, `<https://…>`) also ends where that closes, so what
/// follows stays readable. Every step reads the text once: a body can be
/// large, and an agent wrote it.
#[must_use]
pub fn mask_urls(text: &str) -> Cow<'_, str> {
    mask_urls_nested(text, MAX_URL_NESTING)
}

fn mask_urls_nested(text: &str, nesting: u8) -> Cow<'_, str> {
    if !text.contains(['?', '#', '@']) {
        return Cow::Borrowed(text);
    }
    rewrite(text, |out| {
        let mut at = 0;
        for word in text.split_inclusive(char::is_whitespace) {
            let end = at + word.len();
            while let Some(url) = next_url(&text[at..end]) {
                let url = at + url.start..at + url.end;
                if let Cow::Owned(masked) = mask_url(&text[url.clone()], nesting) {
                    out.replace(url.clone(), &masked);
                }
                at = url.end;
            }
            at = end;
        }
    })
}

/// A copy of a text with some ranges replaced, made only once one is.
struct Rewrite<'a> {
    text: &'a str,
    out: String,
    copied: usize,
}

impl Rewrite<'_> {
    /// Ranges come in order and never overlap.
    fn replace(&mut self, range: Range<usize>, with: &str) {
        self.out.push_str(&self.text[self.copied..range.start]);
        self.out.push_str(with);
        self.copied = range.end;
    }
}

fn rewrite<'a>(text: &'a str, edit: impl FnOnce(&mut Rewrite<'a>)) -> Cow<'a, str> {
    let mut rewrite = Rewrite {
        text,
        out: String::new(),
        copied: 0,
    };
    edit(&mut rewrite);
    if rewrite.copied == 0 {
        return Cow::Borrowed(text);
    }
    rewrite.out.push_str(&text[rewrite.copied..]);
    Cow::Owned(rewrite.out)
}

/// Where the first URL of a word stands: from its scheme, or the whole word
/// for an address with none.
fn next_url(word: &str) -> Option<Range<usize>> {
    let whole = word.trim_end().len();
    let scheme = word.find("://");
    if word[..scheme.unwrap_or(word.len())].contains(['?', '#']) {
        return Some(0..whole);
    }
    let scheme = scheme?;
    // A scheme is ASCII, so its characters are its bytes.
    let name = word[..scheme]
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
        .count();
    let start = scheme - name;
    let end = word[..start]
        .chars()
        .next_back()
        .and_then(|open| closed_at(&word[scheme..], open))
        .map_or(whole, |n| scheme + n);
    Some(start..end)
}

/// Where the quote or tag that `open` opened closes in `text`. A quote with
/// more of a URL behind it (`?id='a1'&sig=…`) is the URL's own.
fn closed_at(text: &str, open: char) -> Option<usize> {
    let close = match open {
        '"' | '\'' | '`' => open,
        '<' => return text.find('>'),
        '>' => return text.find('<'),
        _ => return None,
    };
    text.match_indices(close).map(|(at, _)| at).find(|at| {
        !text[at + 1..].starts_with(|c: char| c.is_alphanumeric() || matches!(c, '&' | '=' | '%'))
    })
}

/// One URL, or a bare path and query, with its credentials masked.
fn mask_url(url: &str, nesting: u8) -> Cow<'_, str> {
    rewrite(url, |out| {
        let query = url.find(['?', '#']).unwrap_or(url.len());
        if let Some(secret) = userinfo_secret(&url[..query]) {
            out.replace(secret, MASK);
        }
        let mut at = query;
        // A value ends where a server ends it, at `&` or `#`.
        for part in url[query..].split_inclusive(['&', '#']) {
            let end = at + part.trim_end_matches(['&', '#']).len();
            mask_part(out, at..end, nesting);
            at += part.len();
        }
    })
}

/// The secret in front of a URL's host: what follows the `:` of
/// `name:secret@`, or all of it when there is no `:` (`https://token@host`).
/// It may hold an `@`: the last one before the path ends it.
fn userinfo_secret(base: &str) -> Option<Range<usize>> {
    let start = base.find("://")? + 3;
    let authority = base[start..].split('/').next().unwrap_or_default();
    let end = start + authority.rfind('@')?;
    let secret = base[start..end].find(':').map_or(start, |n| start + n + 1);
    (secret < end).then_some(secret..end)
}

/// Mask one `name=value` of a query. A `;` or a `?` in it may start another
/// name (`&amp;key=…`, `next=/files?key=…`): the first name that marks a
/// credential hides the rest. What stands before that may hold a whole URL,
/// percent-encoded or as it is.
fn mask_part(out: &mut Rewrite<'_>, part: Range<usize>, nesting: u8) {
    let text = &out.text[part.clone()];
    let mut at = 0;
    let mut secret = None;
    for pair in text.split_inclusive([';', '?']) {
        if let Some((name, _)) = pair.split_once('=') {
            if is_url_credential(name) {
                secret = Some(at + name.len() + 1);
                break;
            }
        }
        at += pair.len();
    }
    let shown = secret.map_or(text.len(), |_| at);
    let value = text[..shown].find('=').map_or(0, |n| n + 1);
    if let Cow::Owned(masked) = mask_inner_urls(&text[value..shown], nesting) {
        out.replace(part.start + value..part.start + shown, &masked);
    }
    if let Some(secret) = secret.filter(|&n| n < text.len()) {
        out.replace(part.start + secret..part.end, MASK);
    }
}

/// A query's or a form's value with the credentials of each URL it holds
/// masked. A percent-encoded one is encoded again. Borrowed when it holds
/// none.
fn mask_inner_urls(value: &str, nesting: u8) -> Cow<'_, str> {
    if nesting == 0 {
        return Cow::Borrowed(value);
    }
    if value.contains("://") {
        return mask_urls_nested(value, nesting - 1);
    }
    if !value.contains('%') {
        return Cow::Borrowed(value);
    }
    let spaced = value.replace('+', " ");
    let decoded = percent_decode_str(&spaced).decode_utf8_lossy();
    match mask_urls_nested(&decoded, nesting - 1) {
        Cow::Owned(masked) => {
            Cow::Owned(form_urlencoded::byte_serialize(masked.as_bytes()).collect())
        }
        Cow::Borrowed(_) => Cow::Borrowed(value),
    }
}

/// A parsed value as the card may show it: a secret-named key's value is
/// `***` (whatever its shape), strings are elided by [`redact_string`].
pub(crate) fn redact_value(key: Option<&str>, v: &Value) -> Value {
    if key.is_some_and(is_sensitive_key) {
        return Value::String("***".into());
    }
    match v {
        Value::String(s) => Value::String(redact_string(s)),
        Value::Array(a) => Value::Array(a.iter().map(|x| redact_value(None, x)).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, x)| (k.clone(), redact_value(Some(k), x)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// A string value as the card may show it: a base64 blob or a long string is
/// replaced by its size.
pub(crate) fn redact_string(s: &str) -> String {
    let n = s.chars().count();
    if looks_like_base64_blob(s) {
        return format!("<{n} chars, base64>");
    }
    if n > 96 {
        return format!("<{n} chars>");
    }
    s.to_string()
}

pub(crate) fn looks_like_base64_blob(s: &str) -> bool {
    let n = s.len();
    // A long address has the same characters, and a person must read it.
    if n < 100 || s.contains("://") {
        return false;
    }
    let b64 = s
        .bytes()
        .filter(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'-' | b'_'))
        .count();
    b64 as f64 >= 0.97 * n as f64
}

/// Mask the values of secret-named fields in a request body's text, so the
/// rest reads exactly as sent. Returns the text and whether anything was
/// masked. A value cut off by truncation is masked through the end.
///
/// - JSON: a string value keeps its quotes (`"password": "***"`); a number,
///   literal, object or array becomes `"***"` whole.
/// - Multipart form (`Content-Disposition: form-data; name="password"`):
///   the part's value, through its closing boundary line.
/// - Form style (`a=b&c=d`): `password=***`, through the next `&`.
/// - A URL in any of them: its credentials ([`mask_urls`]), read from the
///   value as the service reads it, so an escaped or percent-encoded one
///   (`?a=1\u0026key=…`, `url=https%3A%2F%2F…`) hides the same.
#[must_use]
pub fn mask_secrets(text: &str) -> (String, bool) {
    if starts_like_json(text) {
        let masked = mask_text(text);
        let hit = matches!(masked, Cow::Owned(_));
        return (masked.into_owned(), hit);
    }
    let (text, json_hit) = mask_json_values(text);
    let urls = mask_urls(&text);
    let urls_hit = matches!(urls, Cow::Owned(_));
    let (text, pairs_hit) = if is_multipart(&urls) {
        mask_multipart_values(&urls)
    } else {
        mask_form_values(&urls)
    };
    (text, json_hit || urls_hit || pairs_hit)
}

/// A text a card shows, or a string of a JSON body, with what is secret in
/// it masked: the values of the secret-named fields when it is JSON itself,
/// and the credentials of every URL it holds. Borrowed when there is nothing
/// to mask.
///
/// JSON inside a string of JSON doubles the backslashes in front of its
/// quotes, so a body holds only a few levels of it, however large it is.
pub(crate) fn mask_text(text: &str) -> Cow<'_, str> {
    if !starts_like_json(text) {
        return mask_urls(text);
    }
    let (masked, hit) = mask_json_values(text);
    if !is_json(text) {
        // A URL may stand outside of its strings.
        if let Cow::Owned(masked) = mask_urls(&masked) {
            return Cow::Owned(masked);
        }
    }
    if hit {
        Cow::Owned(masked)
    } else {
        Cow::Borrowed(text)
    }
}

/// Whether `text` is JSON, also one that was cut. `[Note] see …` is none.
fn is_json(text: &str) -> bool {
    serde_json::from_str::<IgnoredAny>(text).map_or_else(|e| e.is_eof(), |_| true)
}

fn starts_like_json(text: &str) -> bool {
    text.trim_start().starts_with(['{', '['])
}

/// The inside of a JSON string as its reader reads it. `None` when it is not
/// the inside of one.
fn read_json_string(inside: &str) -> Option<String> {
    serde_json::from_str(&format!("\"{inside}\"")).ok()
}

/// Whether the name of a JSON member, as written, names a secret:
/// `\u0074oken` is `token` to its reader.
fn is_sensitive_member(name: &str) -> bool {
    is_sensitive_key(name)
        || (name.contains('\\')
            && read_json_string(name).is_some_and(|name| is_sensitive_key(&name)))
}

/// The inside of a JSON string as written, with what is secret in it masked
/// ([`mask_text`]). `None` when there is nothing. The string is read as JSON
/// reads it and written again, so an escape inside a URL hides nothing. One
/// the gateway's peek cut may end in half an escape, which is dropped.
fn mask_json_string(inside: &str) -> Option<String> {
    // A character outside the first plane is two `\uXXXX`.
    const LONGEST_ESCAPE: usize = 12;
    if !inside.contains(['?', '#', '@', '\\']) {
        return None;
    }
    let read = (0..LONGEST_ESCAPE)
        .find_map(|cut| read_json_string(inside.get(..inside.len().checked_sub(cut)?)?));
    let Some(read) = read else {
        // Not a JSON string after all (a quote in plain text).
        return match mask_urls(inside) {
            Cow::Owned(masked) => Some(masked),
            Cow::Borrowed(_) => None,
        };
    };
    let Cow::Owned(masked) = mask_text(&read) else {
        return None;
    };
    let written = Value::String(masked).to_string();
    Some(written[1..written.len() - 1].to_string())
}

fn mask_json_values(text: &str) -> (String, bool) {
    // Byte-level on purpose: every index below is only ever used to copy
    // bytes, never to slice a `str`, so no input (truncated, odd escapes,
    // multi-byte chars) can panic, and the scan never stops early.
    let b = text.as_bytes();
    let n = b.len();
    let mut out: Vec<u8> = Vec::with_capacity(n);
    let mut hit = false;
    let mut copied = 0;
    let mut i = 0;
    // Index of the closing quote of the string opening at `q` (`n` if cut).
    let string_end = |q: usize| {
        let mut e = q + 1;
        while e < n && b[e] != b'"' {
            e += if b[e] == b'\\' { 2 } else { 1 };
        }
        e.min(n)
    };
    // Index just past the object/array opening at `o` (`n` if cut).
    let container_end = |o: usize| {
        let mut depth = 0usize;
        let mut e = o;
        while e < n {
            match b[e] {
                b'"' => e = string_end(e),
                b'{' | b'[' => depth += 1,
                b'}' | b']' => {
                    depth -= 1;
                    if depth == 0 {
                        return e + 1;
                    }
                }
                _ => {}
            }
            e += 1;
        }
        n
    };
    let skip_ws = |mut k: usize| {
        while k < n && b[k].is_ascii_whitespace() {
            k += 1;
        }
        k
    };
    while i < n {
        if b[i] != b'"' {
            i += 1;
            continue;
        }
        let key_end = string_end(i);
        let colon = skip_ws(key_end + 1);
        let is_key = key_end < n && colon < n && b[colon] == b':';
        let inside = String::from_utf8_lossy(&b[i + 1..key_end.max(i + 1)]);
        let v = skip_ws(colon + 1);
        if !is_key || v >= n || !is_sensitive_member(&inside) {
            // Nothing its name hides: only a URL or JSON in it may.
            if let Some(masked) = mask_json_string(&inside) {
                out.extend_from_slice(&b[copied..=i]);
                out.extend_from_slice(masked.as_bytes());
                copied = key_end;
                hit = true;
            }
            i = if is_key { v } else { key_end + 1 };
            continue;
        }
        // (keep through, resume copying at, mask, continue scanning at)
        let (keep_to, resume_at, mask, next): (usize, usize, &[u8], usize) = match b[v] {
            b'"' => {
                let e = string_end(v);
                (v + 1, e, b"***", e + 1)
            }
            b'{' | b'[' => {
                let e = container_end(v);
                (v, e, b"\"***\"", e)
            }
            _ => {
                let mut e = v;
                while e < n && !matches!(b[e], b',' | b'}' | b']') && !b[e].is_ascii_whitespace() {
                    e += 1;
                }
                (v, e, b"\"***\"", e)
            }
        };
        out.extend_from_slice(&b[copied..keep_to]);
        out.extend_from_slice(mask);
        copied = resume_at;
        hit = true;
        i = next;
    }
    if copied < n {
        out.extend_from_slice(&b[copied..]);
    }
    (String::from_utf8_lossy(&out).into_owned(), hit)
}

/// A body with multipart form parts, whatever its declared type.
pub(crate) fn is_multipart(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("content-disposition:") && lower.contains("form-data")
}

/// Mask each multipart part whose field name is secret-named: everything
/// between the part's blank line and its boundary line (`\r\n--…`). A part
/// cut off by truncation is masked through the end.
fn mask_multipart_values(text: &str) -> (String, bool) {
    // ASCII lowercasing keeps every byte offset, and every offset below is
    // found by an ASCII pattern, so each lands on a char boundary of `text`.
    // Without an opening delimiter, mask sensitive parts through EOF.
    let boundary = text.split_once('\n').and_then(|(line, _)| {
        let line = line.trim_end_matches('\r').trim_end_matches([' ', '\t']);
        let token = line.strip_prefix("--")?;
        (!token.is_empty() && token.len() <= 70 && !token.ends_with("--")).then_some(line)
    });
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut hit = false;
    let mut copied = 0;
    let mut from = 0;
    while let Some(at) = lower[from..].find("content-disposition:") {
        let header = from + at;
        let line_end = lower[header..]
            .find('\n')
            .map_or(lower.len(), |e| header + e);
        let Some(name) = part_name(&text[header..line_end]) else {
            from = line_end;
            continue;
        };
        let Some(value_start) = ["\r\n\r\n", "\n\n"]
            .iter()
            .filter_map(|blank| {
                lower[header..]
                    .find(blank)
                    .map(|e| header + e + blank.len())
            })
            .min()
        else {
            break;
        };
        let value_end = boundary
            .and_then(|boundary| {
                let mut offset = value_start;
                for line in text[value_start..].split_inclusive('\n') {
                    let delimiter = line
                        .trim_end_matches('\n')
                        .trim_end_matches('\r')
                        .trim_end_matches([' ', '\t']);
                    // Match the complete, case-sensitive delimiter, never a prefix.
                    if delimiter == boundary || delimiter.strip_suffix("--") == Some(boundary) {
                        if offset == value_start {
                            return Some(value_start);
                        }
                        let end = offset - 1;
                        return Some(if text[..end].ends_with('\r') {
                            end - 1
                        } else {
                            end
                        });
                    }
                    offset += line.len();
                }
                None
            })
            .unwrap_or(text.len());
        if is_sensitive_key(&name) && value_end > value_start {
            out.push_str(&text[copied..value_start]);
            out.push_str("***");
            copied = value_end;
            hit = true;
        }
        from = if boundary.is_none() && !is_sensitive_key(&name) {
            value_start
        } else {
            value_end
        };
    }
    out.push_str(&text[copied..]);
    (out, hit)
}

/// The field name in a part's `Content-Disposition` line (`name="password"`),
/// never its `filename=`.
fn part_name(line: &str) -> Option<String> {
    // Parse whole parameters so filename and quoted semicolons cannot spoof name.
    let mut rest = line.split_once(';')?.1;
    while !rest.is_empty() {
        rest = rest.trim_start();
        let (key, value) = rest.split_once('=')?;
        let value = value.trim_start();
        let (name, tail) = if let Some(quoted) = value.strip_prefix('"') {
            let mut name = String::new();
            let mut escaped = false;
            let mut end = quoted.len();
            for (at, ch) in quoted.char_indices() {
                if escaped {
                    name.push(ch);
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == '"' {
                    end = at + 1;
                    break;
                } else {
                    name.push(ch);
                }
            }
            (name, &quoted[end..])
        } else {
            let end = value.find(';').unwrap_or(value.len());
            (value[..end].trim().to_string(), &value[end..])
        };
        if key.trim().eq_ignore_ascii_case("name") {
            return Some(name);
        }
        rest = tail.trim_start().strip_prefix(';')?;
    }
    None
}

fn mask_form_values(text: &str) -> (String, bool) {
    // Only bodies that look like `a=b&c=d`.
    if !text.contains('=') {
        return (text.to_string(), false);
    }
    let mut hit = false;
    let parts: Vec<String> = text
        .split('&')
        .map(|pair| match pair.split_once('=') {
            Some((k, _)) if is_sensitive_key(k.trim()) => {
                hit = true;
                format!("{k}=***")
            }
            Some((k, v)) => match mask_inner_urls(v, MAX_URL_NESTING) {
                Cow::Owned(masked) => {
                    hit = true;
                    format!("{k}={masked}")
                }
                Cow::Borrowed(_) => pair.to_string(),
            },
            None => pair.to_string(),
        })
        .collect();
    (parts.join("&"), hit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_secret_named_fields_and_leaves_the_rest_verbatim() {
        let (text, hit) = mask_secrets(
            r#"{"username":"ada","password":"hunter2","nested":{"client_secret":"s3","n":1},"api_key":12345,"note":"password is fine here"}"#,
        );
        assert!(hit);
        // A secret-looking word inside a normal value is left alone.
        assert_eq!(
            text,
            r#"{"username":"ada","password":"***","nested":{"client_secret":"***","n":1},"api_key":"***","note":"password is fine here"}"#
        );
    }

    /// The card hides a secret key's value whatever its shape, so the raw
    /// view must too: an object or array under a secret key is masked whole.
    #[test]
    fn a_secret_name_written_with_escapes_still_hides_its_value() {
        for (body, shown) in [
            (
                r#"{"\u0074oken":"s3cr3t","n":1}"#,
                r#"{"\u0074oken":"***","n":1}"#,
            ),
            (
                r#"{"token\"id":"s3cr3t","n":1}"#,
                r#"{"token\"id":"***","n":1}"#,
            ),
            (
                r#"{"\u0070assword":["s3cr3t"]}"#,
                r#"{"\u0070assword":"***"}"#,
            ),
            (
                r#"{"body":"{\"\\u0074oken\":\"s3cr3t\"}"}"#,
                r#"{"body":"{\"\\u0074oken\":\"***\"}"}"#,
            ),
        ] {
            assert_eq!(mask_secrets(body), (shown.to_string(), true), "{body}");
        }
    }

    #[test]
    fn masks_an_object_or_array_under_a_secret_key_whole() {
        let (text, hit) = mask_secrets(
            r#"{"api_keys":["k1","k2"],"secret":{"v":"x","deep":[{"a":"]"}]},"after":"kept"}"#,
        );
        assert!(hit);
        assert_eq!(text, r#"{"api_keys":"***","secret":"***","after":"kept"}"#);
        // Cut off inside the container: masked through the end.
        let (text, _) = mask_secrets(r#"{"token":{"value":"abcdef"#);
        assert_eq!(text, r#"{"token":"***""#);
    }

    #[test]
    fn masks_a_secret_cut_off_by_truncation() {
        let (text, hit) = mask_secrets(r#"{"a":"x","token":"abcdefghijkl"#);
        assert!(hit);
        assert!(!text.contains("abcdef"), "partial secret leaked: {text}");
    }

    #[test]
    fn masks_form_encoded_secrets() {
        let (text, hit) = mask_secrets("grant_type=password&username=ada&password=hunter2");
        assert!(hit);
        assert_eq!(text, "grant_type=password&username=ada&password=***");
    }

    /// A multipart field reads as sent in the raw view, so a secret-named
    /// one is masked there exactly as the card hides it.
    #[test]
    fn masks_secret_named_multipart_fields() {
        let body = "--XX\r\nContent-Disposition: form-data; name=\"user\"\r\n\r\nada\r\n\
                    --XX\r\nContent-Disposition: form-data; name=\"password\"\r\n\r\nhunter2\r\n\
                    --XX\r\nContent-Disposition: form-data; name=\"doc\"; filename=\"token.txt\"\r\n\
                    Content-Type: text/plain\r\n\r\nhello\r\n--XX--\r\n";
        let (text, hit) = mask_secrets(body);
        assert!(hit);
        assert!(!text.contains("hunter2"), "{text}");
        assert!(
            text.contains("name=\"password\"\r\n\r\n***\r\n--XX"),
            "{text}"
        );
        // Other fields, and a part whose FILE name looks secret, read as sent.
        assert!(text.contains("\r\n\r\nada\r\n") && text.contains("\r\n\r\nhello\r\n"));
        // Cut off inside the secret part: masked through the end.
        let (text, hit) =
            mask_secrets("--XX\nContent-Disposition: form-data; name=\"api_key\"\n\nsk-live-abc");
        assert!(hit);
        assert!(!text.contains("sk-live"), "{text}");
    }

    #[test]
    fn multipart_fake_delimiters_never_reveal_secret_suffixes() {
        for fake in ["--FAKE", "--XXsuffix", "--xx", "--XX--suffix"] {
            let body = format!("--XX\r\nContent-Disposition: form-data; name=password\r\n\r\nfirst\r\n{fake}\r\nsecret-suffix\r\n--XX\r\nContent-Disposition: form-data; name=note\r\n\r\nkeep me\r\n--XX--\r\n");
            let (masked, hit) = mask_secrets(&body);
            assert!(hit);
            assert!(
                !masked.contains("first") && !masked.contains("secret-suffix"),
                "{masked}"
            );
            assert!(masked.contains("keep me"), "{masked}");
        }
    }

    #[test]
    fn multipart_names_allow_spacing_case_and_quoted_parameters() {
        for name in [
            "NaMe = PaSsWoRd",
            "name=\"password\"",
            "name = \"pass\\word\"",
            "filename=\"safe; name=note\"; NAME\t=\tpassword",
        ] {
            let body =
                format!("--XX\nCONTENT-DISPOSITION: FORM-DATA; {name}\n\ncredential\n--XX--\n");
            let (masked, hit) = mask_secrets(&body);
            assert!(hit && !masked.contains("credential"), "{masked}");
        }
        assert_eq!(
            part_name("Content-Disposition: form-data; filename=\"name=password\"; name=note"),
            Some("note".into())
        );
    }

    #[test]
    fn multipart_empty_harmless_part_does_not_skip_following_secret() {
        let body = "--XX\nContent-Disposition: form-data; name=note\n\n--XX\nContent-Disposition: form-data; name=password\n\ncredential\n--XX--\n";
        let (masked, hit) = mask_secrets(body);
        assert!(hit && !masked.contains("credential"), "{masked}");
    }

    #[test]
    fn multipart_without_reliable_boundary_masks_through_eof() {
        for prefix in ["", "preamble\n"] {
            let body = format!("{prefix}Content-Disposition: form-data; name=note\n\nharmless\n--guess\nContent-Disposition: form-data; name=password\n\nsecret-start\n--fake\nsecret-suffix");
            let (masked, hit) = mask_secrets(&body);
            assert!(hit);
            assert!(masked.ends_with("***"), "{masked}");
            assert!(!masked.contains("secret-start") && !masked.contains("secret-suffix"));
        }
        for ending in ["cut-secret", "cut-secret\n--X", "cut-secret\n--XXsuffix"] {
            let body = format!("--XX\nContent-Disposition: form-data; name=password\n\n{ending}");
            assert!(mask_secrets(&body).0.ends_with("***"));
        }
    }

    #[test]
    fn url_credentials_cover_what_a_body_key_list_misses() {
        for name in [
            "X-Amz-Signature",
            "sig",
            "code",
            "upload_id",
            "tempauth",
            "subscription-key",
        ] {
            assert!(is_url_credential(name), "{name}");
            assert!(!is_sensitive_key(name), "{name} is already a body secret");
        }
        // Decoded before matching: `access%5Ftoken` is `access_token`.
        assert!(is_url_credential("access%5Ftoken"));
        for name in ["startDateTime", "$top", "keyword", "page"] {
            assert!(!is_url_credential(name), "{name}");
        }
    }

    #[test]
    fn a_urls_credentials_are_masked_wherever_it_stands() {
        for (text, shown) in [
            (
                "https://x.test/f?key=LIVE&page=2",
                "https://x.test/f?key=***&page=2",
            ),
            ("/f?key=LIVE&page=2", "/f?key=***&page=2"),
            (
                "https://x.test/#access_token=LIVE&state=1",
                "https://x.test/#access_token=***&state=1",
            ),
            ("https://ada:LIVE@x.test/f", "https://ada:***@x.test/f"),
            ("https://ada:LIVE@LIVE@x.test/f", "https://ada:***@x.test/f"),
            ("https://LIVE@x.test/f", "https://***@x.test/f"),
            (
                "postgres://ada:LIVE@db.test/app",
                "postgres://ada:***@db.test/app",
            ),
            // In prose, a link, a tag and a list.
            (
                "See https://x.test/f?sig=LIVE and\nhttps://y.test/?token=LIVE now",
                "See https://x.test/f?sig=*** and\nhttps://y.test/?token=*** now",
            ),
            (
                "<a href=\"https://x.test/f?key=LIVE\">the file</a>",
                "<a href=\"https://x.test/f?key=***\">the file</a>",
            ),
            (
                "<https://x.test/f?key=LIVE>, thanks",
                "<https://x.test/f?key=***>, thanks",
            ),
            (
                "['https://x.test/?key=LIVE','https://y.test/?key=LIVE']",
                "['https://x.test/?key=***','https://y.test/?key=***']",
            ),
            // An HTML-escaped `&`, and a value with a `;` or an `=` in it.
            (
                "https://x.test/f?a=1&amp;key=LIVE",
                "https://x.test/f?a=1&amp;key=***",
            ),
            (
                "https://x.test/f?key=LIVE;LIVE==&a=1",
                "https://x.test/f?key=***&a=1",
            ),
            // A URL inside a URL, encoded or as it is.
            (
                "https://x.test/?next=https%3A%2F%2Fy.test%2F%3Fkey%3DLIVE&a=1",
                "https://x.test/?next=https%3A%2F%2Fy.test%2F%3Fkey%3D***&a=1",
            ),
            (
                "https://x.test/?next=https://y.test/?key=LIVE&a=1",
                "https://x.test/?next=https://y.test/?key=***&a=1",
            ),
            (
                "https://x.test/?next=https://ada:LIVE@y.test/&a=1",
                "https://x.test/?next=https://ada:***@y.test/&a=1",
            ),
        ] {
            assert_eq!(mask_urls(text), shown);
        }
    }

    /// `'` is a URL's own character too: SharePoint and OData put it around
    /// ids, before and inside the query.
    #[test]
    fn a_quote_inside_a_url_does_not_end_it() {
        for text in [
            "/_api/web/f('a')/add(url='b')?guid='a1'&tempauth=LIVE",
            "https://x.test/f('a')?guid='a1'&tempauth=LIVE",
            "'https://x.test/f?guid='a1'&tempauth=LIVE'",
            "'https://x.test/f?guid='&tempauth=LIVE'",
        ] {
            let shown = mask_urls(text);
            assert!(shown.contains("tempauth=***"), "{shown}");
            assert!(!shown.contains("LIVE"), "{shown}");
        }
    }

    #[test]
    fn a_long_address_is_not_taken_for_base64() {
        let path = "docs/".repeat(30);
        assert!(!looks_like_base64_blob(&format!("https://x.test/{path}")));
        assert!(looks_like_base64_blob(&path));
    }

    #[test]
    fn a_text_with_no_credential_in_a_url_is_not_copied() {
        for text in [
            "Is it ready? Mail ada@x.test #soon",
            "https://x.test/@ada/f?page=2&q=a%20b#top",
            "https://x.test/users/ada@x.test/messages?limit=5",
            "https://x.test/?next=https%3A%2F%2Fy.test%2F%3Fpage%3D2",
            "://?#@&;=",
            "",
        ] {
            assert!(matches!(mask_urls(text), Cow::Borrowed(t) if t == text));
        }
    }

    /// The raw view hides a URL's credentials as the service reads the URL,
    /// whatever way the body writes it, and stays the same everywhere else.
    #[test]
    fn the_raw_view_masks_a_urls_credentials_in_every_kind_of_body() {
        for (body, shown) in [
            (
                r#"{"url": "https://x.test/hook?key=LIVE&a=1", "n":  1}"#,
                r#"{"url": "https://x.test/hook?key=***&a=1", "n":  1}"#,
            ),
            // An escape inside the name, and an escaped quote around it.
            (
                r#"{"url":"https:\/\/x.test\/?a=1\u0026k\u0065y=LIVE"}"#,
                r#"{"url":"https://x.test/?a=1&key=***"}"#,
            ),
            (
                r#"{"html":"<a href=\"https://x.test/?key=LIVE\">f</a>"}"#,
                r#"{"html":"<a href=\"https://x.test/?key=***\">f</a>"}"#,
            ),
            // JSON in a string, and in a string of that.
            (
                r#"{"body":"{\"password\":\"LI\\\"VE\",\"n\":1}","m":2}"#,
                r#"{"body":"{\"password\":\"***\",\"n\":1}","m":2}"#,
            ),
            (
                r#"["[{\"a\":\"{\\\"token\\\":[\\\"LIVE\\\"]}\"}]"]"#,
                r#"["[{\"a\":\"{\\\"token\\\":\\\"***\\\"}\"}]"]"#,
            ),
            // In a list, as a key, and cut by the peek in half an escape.
            (
                r#"["https://x.test/?sig=LIVE"]"#,
                r#"["https://x.test/?sig=***"]"#,
            ),
            (
                r#"{"https://x.test/?sig=LIVE":true}"#,
                r#"{"https://x.test/?sig=***":true}"#,
            ),
            (
                r#"{"url":"https://x.test/?sig=LIVE\u00"#,
                r#"{"url":"https://x.test/?sig=***"#,
            ),
            (
                "a=1&url=https%3A%2F%2Fx.test%2F%3Fkey%3DLIVE%26b%3D2&c=3",
                "a=1&url=https%3A%2F%2Fx.test%2F%3Fkey%3D***%26b%3D2&c=3",
            ),
            (
                "text=see+https%3A%2F%2Fx.test%2F%3Fkey%3DLIVE+now",
                "text=see+https%3A%2F%2Fx.test%2F%3Fkey%3D***+now",
            ),
            ("Get https://x.test/?key=LIVE now", "Get https://x.test/?key=*** now"),
            // It starts like JSON, and is none.
            ("[Note] https://x.test/?key=LIVE now", "[Note] https://x.test/?key=*** now"),
            // Cut, with a number behind the URL: that stays.
            (
                r#"{"text":"at https://x.test/?key=LIVE","amount":500,"note":"#,
                r#"{"text":"at https://x.test/?key=***","amount":500,"note":"#,
            ),
            (
                "--b\r\nContent-Disposition: form-data; name=\"url\"\r\n\r\nhttps://x.test/?key=LIVE\r\n--b--",
                "--b\r\nContent-Disposition: form-data; name=\"url\"\r\n\r\nhttps://x.test/?key=***\r\n--b--",
            ),
        ] {
            assert_eq!(mask_secrets(body), (shown.to_string(), true));
        }
        for body in [
            r#"{"url":"https:\/\/x.test\/?page=2\u0026q=caf\u00e9","at":"ada@x.test"}"#,
            "a=1&url=https%3a%2f%2fx.test%2f%3fpage%3d2",
        ] {
            assert_eq!(mask_secrets(body), (body.to_string(), false));
        }
    }

    #[test]
    fn survives_hostile_input_without_panicking() {
        for s in [
            "\"",
            "\"\\",
            "{\"password\":",
            "{\"password\"",
            "{\"password\":\"é\\\"",
            "\"a\":\"b\"\"password\":1",
            "{\"🔑password\":\"x\"}",
            "{\"secret\":[[[\"",
            "{\"secret\":]]]}",
            "Content-Disposition: form-data; name=\"password",
            "Content-Disposition: form-data; name=\"token\"\r\n\r\n",
            "content-disposition:form-data;name=\"é\"\n\né\n--",
        ] {
            let _ = mask_secrets(s);
        }
    }

    #[test]
    fn header_and_spaced_spellings_name_the_same_secret() {
        for key in [
            "X-Api-Key",
            "api key",
            "api.key",
            "Client-Secret",
            "x-access-key",
            "user.pin",
        ] {
            assert!(is_sensitive_key(key), "{key}");
        }
        assert!(!is_sensitive_key("Content-Type"));
    }

    /// An account sign-in carries more than a password: a 2FA key (TOTP
    /// seed), a one-time PIN, and session cookies each sign in on their own
    /// (HeyReach's `li_account/Connect`, `SubmitPin`, `ConnectWithCookies`).
    #[test]
    fn sign_in_secrets_are_masked_on_the_card_and_in_the_raw_view() {
        for key in [
            "twoFactorAuthKey",
            "two_factor_code",
            "pin",
            "PIN",
            "card-pin",
        ] {
            assert!(is_sensitive_key(key), "{key}");
        }
        assert!(is_sensitive_key("cookies") && is_sensitive_key("Set-Cookie"));
        // A PIN only as the whole name or its last word.
        for key in ["shipping", "pinned", "mapping", "spinner", "pin_id"] {
            assert!(!is_sensitive_key(key), "{key}");
        }
        let (text, hit) = mask_secrets(
            r#"{"username":"u@example.com","twoFactorAuthKey":"JBSWY3DPEHPK3PXP","accountId":1,"pin":"123456","cookies":[{"name":"li_at","value":"AQEDAR-cookie"}]}"#,
        );
        assert!(hit);
        assert_eq!(
            text,
            r#"{"username":"u@example.com","twoFactorAuthKey":"***","accountId":1,"pin":"***","cookies":"***"}"#
        );
    }

    #[test]
    fn redacted_values_hide_secrets_of_any_shape() {
        let v: Value = serde_json::from_str(r#"{"token":["a"],"name":"ok"}"#).unwrap();
        assert_eq!(
            redact_value(None, &v),
            serde_json::json!({"token":"***","name":"ok"})
        );
    }
}
