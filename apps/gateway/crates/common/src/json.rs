//! Reading a field of a JSON request body so that every parser agrees.
//!
//! serde_json keeps the last of two equal keys, and an upstream may keep the
//! first. A key written with an escape (`"quer\u0079"`) decodes to the same
//! name without matching it as text. Either way the gateway could read one
//! value while the upstream acts on another. So a field counts only when its
//! key is written once, literally, at the top level.

/// The string value of top-level field `key` in the JSON object `body`, only
/// when every parser reads the same one: `body` is a JSON object, `key` is
/// written exactly once at its top level and literally (no top-level key
/// holds an escape), and its value is a string. Anything else is `None`.
#[must_use]
pub fn sole_string_field(body: &[u8], key: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_slice(body).ok()?;
    let value = parsed.as_object()?.get(key)?.as_str()?;
    (count_top_level_literal_keys(body, key.as_bytes()) == Some(1)).then(|| value.to_string())
}

/// Count the top-level object keys of `text` that are literally `key`.
/// `None` when any top-level key holds a backslash escape, since a decoded
/// key could then alias `key` without matching it as text. Assumes `text`
/// already parsed as a JSON object, so the scan only tracks strings and
/// depth.
fn count_top_level_literal_keys(text: &[u8], key: &[u8]) -> Option<usize> {
    let mut count = 0;
    let mut depth = 0i32;
    let mut i = 0usize;
    let len = text.len();
    while i < len {
        let c = text[i];
        if c == b'"' {
            let start = i + 1;
            let mut has_escape = false;
            i += 1;
            while i < len && text[i] != b'"' {
                if text[i] == b'\\' {
                    has_escape = true;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= len {
                return None; // unterminated (cannot happen after a parse)
            }
            let value = &text[start..i];
            i += 1; // closing quote
            let mut j = i;
            while j < len && matches!(text[j], b' ' | b'\t' | b'\n' | b'\r') {
                j += 1;
            }
            if depth == 1 && j < len && text[j] == b':' {
                if has_escape {
                    return None;
                }
                if value == key {
                    count += 1;
                }
            }
            continue;
        }
        if c == b'{' || c == b'[' {
            depth += 1;
        } else if c == b'}' || c == b']' {
            depth -= 1;
        }
        i += 1;
    }
    Some(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn field(body: &str) -> Option<String> {
        sole_string_field(body.as_bytes(), "operation")
    }

    #[test]
    fn reads_a_field_written_once() {
        assert_eq!(
            field(r#"{"operation":"download","objects":[]}"#).as_deref(),
            Some("download")
        );
        assert_eq!(
            field(r#"{ "operation" : "upload" }"#).as_deref(),
            Some("upload")
        );
        // A key of the same name deeper down is not the field.
        assert_eq!(
            field(r#"{"ref":{"operation":"upload"},"operation":"download"}"#).as_deref(),
            Some("download")
        );
    }

    #[test]
    fn reads_nothing_a_parser_could_read_differently() {
        for body in [
            "",
            "not json",
            "[]",
            r#""download""#,
            r#"{"objects":[]}"#,
            r#"{"operation":["download"]}"#,
            r#"{"operation":"download","operation":"upload"}"#,
            r#"{"operatio\u006e":"download"}"#,
            r#"{"operation":"download","x\"y":1}"#,
            r#"{"operation":"download""#,
        ] {
            assert_eq!(field(body), None, "{body}");
        }
    }
}
