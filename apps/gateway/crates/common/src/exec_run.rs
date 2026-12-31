//! What `onecli exec` says of one run of a command.
//!
//! With every call of a command it runs, `onecli exec` says which run the
//! call belongs to and the command's line as a person would type it. A card
//! made for such a call shows the line, and a person can approve the whole
//! command: the calls of one run of it then go without asking.
//!
//! Both are the agent's own words, and the gateway never sees the program.
//! So the line is only ever shown as text, and what a run may do is bounded
//! by what the gateway does see: the session, the service and the clock.
//!
//! They come as two words of the proxy username (`inject`), or as two
//! request headers in the address form, where there is no username. Neither
//! is logged and neither goes upstream.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;

/// The request header that carries a run's id, in the address form.
pub const RUN_HEADER: &str = "x-onecli-run";

/// The request header that carries the command's line, as base64url
/// without padding, in the address form.
pub const COMMAND_HEADER: &str = "x-onecli-command";

/// Both headers, for the forwarders' strip lists: they are for OneCLI only.
pub const HEADERS: [&str; 2] = [RUN_HEADER, COMMAND_HEADER];

/// The shortest and the longest id a run has.
const ID_LEN: std::ops::RangeInclusive<usize> = 16..=64;

/// The longest command line that is read, in bytes of UTF-8. A longer one
/// is not a command a person could check on a card.
pub const COMMAND_MAX: usize = 512;

/// One run of a command, as `onecli exec` names it.
#[derive(Clone, PartialEq, Eq)]
pub struct ExecRun {
    /// The run's id: 16 to 64 of `[A-Za-z0-9_-]`. Random, and new for
    /// every run.
    pub id: String,
    /// The command's line as it is shown: one line of text, at most
    /// [`COMMAND_MAX`] bytes, with nothing in it that could reorder or hide
    /// text on a card.
    pub command: String,
    /// The line exactly as it was sent: what tells one command from
    /// another. Two lines that differ only in what the shown line is
    /// cleaned of (two spaces inside a quoted word) show the same, and are
    /// not the same command. Never shown and never logged.
    pub exact: String,
}

/// A run prints as its id and its shown line: never the line as sent.
impl std::fmt::Debug for ExecRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExecRun")
            .field("id", &self.id)
            .field("command", &self.command)
            .finish_non_exhaustive()
    }
}

impl ExecRun {
    /// Read a run from its id and its command's line as they are sent, the
    /// line as base64url without padding. `None` unless both read: half of
    /// a run is no run.
    #[must_use]
    pub fn read(id: &str, encoded_command: &str) -> Option<Self> {
        let id_reads = ID_LEN.contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        // Checked before it is decoded: nothing longer is worth the work.
        if !id_reads || encoded_command.len() > COMMAND_MAX.div_ceil(3) * 4 {
            return None;
        }
        let bytes = URL_SAFE_NO_PAD.decode(encoded_command).ok()?;
        if bytes.len() > COMMAND_MAX {
            return None;
        }
        let exact = std::str::from_utf8(&bytes).ok()?;
        let command = one_line(exact);
        (!command.is_empty()).then(|| Self {
            id: id.to_string(),
            command,
            exact: exact.to_string(),
        })
    }

    /// Read a run from a request's own headers ([`HEADERS`]). `get` gives a
    /// header's value by its name.
    #[must_use]
    pub fn from_headers<'a>(get: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        Self::read(get(RUN_HEADER)?.trim(), get(COMMAND_HEADER)?.trim())
    }
}

/// `text` as one line that is safe to show beside other text: every run of
/// white space, control characters and bidi controls becomes one space, and
/// the ends are trimmed. What an agent supplies for a card goes through
/// this, since it is shown as the agent's own words.
#[must_use]
pub fn one_line(text: &str) -> String {
    text.split(|c: char| c.is_whitespace() || is_unsafe_on_a_line(c))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Characters a one-line text must not carry: control characters, and the
/// bidi controls that could reorder the text around it on a card.
fn is_unsafe_on_a_line(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "Zm9vYmFyYmF6cXV4MTIzNA";

    fn encoded(text: &str) -> String {
        URL_SAFE_NO_PAD.encode(text)
    }

    #[test]
    fn a_run_reads_from_its_id_and_its_line() {
        let run = ExecRun::read(ID, &encoded("aws s3 cp s3://acme/q4.csv .")).unwrap();
        assert_eq!(run.id, ID);
        assert_eq!(run.command, "aws s3 cp s3://acme/q4.csv .");
    }

    #[test]
    fn an_id_that_is_not_one_reads_no_run() {
        let line = encoded("ls");
        for id in [
            "",
            "short",
            "has a space inside it",
            "dots.are.not.in.an.id",
            &"a".repeat(65),
        ] {
            assert_eq!(ExecRun::read(id, &line), None, "id {id:?}");
        }
        assert!(ExecRun::read(&"a".repeat(16), &line).is_some());
        assert!(ExecRun::read(&"a".repeat(64), &line).is_some());
    }

    #[test]
    fn a_line_that_does_not_read_is_no_run() {
        // Not base64url, padded, not UTF-8, empty, and only white space.
        for line in [
            "not base64!",
            "bHM=",
            &URL_SAFE_NO_PAD.encode([0xff, 0xfe]),
            "",
            &encoded(" \n\t "),
        ] {
            assert_eq!(ExecRun::read(ID, line), None, "line {line:?}");
        }
    }

    #[test]
    fn a_line_is_read_up_to_its_limit_and_not_past_it() {
        let longest = "a".repeat(COMMAND_MAX);
        assert_eq!(
            ExecRun::read(ID, &encoded(&longest)).unwrap().command,
            longest
        );
        assert_eq!(
            ExecRun::read(ID, &encoded(&"a".repeat(COMMAND_MAX + 1))),
            None
        );
        // Far past it is refused before any of it is decoded.
        assert_eq!(ExecRun::read(ID, &"A".repeat(100_000)), None);
    }

    #[test]
    fn a_line_is_one_line_with_nothing_that_reorders_text() {
        let run = ExecRun::read(
            ID,
            &encoded("  echo \u{202E}evil\u{202C}\r\n  rm\t-rf\u{0007} /tmp/x \u{2066}"),
        )
        .unwrap();
        assert_eq!(run.command, "echo evil rm -rf /tmp/x");
    }

    #[test]
    fn two_lines_that_show_the_same_are_told_apart_by_what_was_sent() {
        let one = ExecRun::read(ID, &encoded("curl -d 'memo=a b' https://x.test")).unwrap();
        let two = ExecRun::read(ID, &encoded("curl -d 'memo=a  b' https://x.test")).unwrap();
        assert_eq!(one.command, two.command);
        assert_ne!(one.exact, two.exact);
        assert_eq!(two.exact, "curl -d 'memo=a  b' https://x.test");
        // A run never prints the line as it was sent.
        assert!(!format!("{two:?}").contains("a  b"));
    }

    #[test]
    fn a_line_in_any_language_survives() {
        let line = "echo שלום 你好 «ça va»";
        assert_eq!(ExecRun::read(ID, &encoded(line)).unwrap().command, line);
    }

    #[test]
    fn headers_give_a_run_only_when_both_are_there() {
        let line = encoded("gh pr list");
        let both = |name: &str| match name {
            RUN_HEADER => Some(ID),
            COMMAND_HEADER => Some(line.as_str()),
            _ => None,
        };
        assert_eq!(ExecRun::from_headers(both).unwrap().command, "gh pr list");
        assert_eq!(
            ExecRun::from_headers(|name| both(name).filter(|_| name == RUN_HEADER)),
            None
        );
        assert_eq!(
            ExecRun::from_headers(|name| both(name).filter(|_| name == COMMAND_HEADER)),
            None
        );
        assert_eq!(ExecRun::from_headers(|_| None), None);
    }
}
