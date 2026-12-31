//! Every `.expose()` call is a place where a plain value leaves [`secret::Secret`].
//! This test pins how many each crate of this workspace has, the way the trace
//! check pins words: a new call fails here until the pin is raised in review,
//! and a removed one fails until the pin is lowered.
//!
//! Counted in source text (`.rs` files under `crates/<name>/`, tests
//! included), so the count is what a reviewer sees with
//! `grep -rn '\.expose()' crates/<name>`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// The pin: crate directory name to its number of `.expose()` calls.
const PINNED: &[(&str, usize)] = &[
    ("apps", 2),
    ("dbproxy", 1),
    // 1Password: 3. A value's header check: 1. Bitwarden: the token read
    // into its parts, sealed at rest, its secret and its bearer sent to
    // Bitwarden, the bearer's organization read, the organization key
    // decoded: 6.
    ("external-source", 10),
    ("inject", 5),
    ("proxy", 16),
    ("secret", 1),
    ("server", 1),
];

const NEEDLE: &str = ".expose()";

fn crates_dir() -> PathBuf {
    // crates/secret -> crates
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("crates dir")
        .to_path_buf()
}

fn count_in(dir: &Path) -> usize {
    let mut total = 0;
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().is_some_and(|n| n == "target") {
                continue;
            }
            total += count_in(&path);
        } else if path.extension().is_some_and(|e| e == "rs") {
            // This file names the needle in its own text: count its calls
            // only, never the constant or the docs.
            if path.ends_with("tests/expose_pin.rs") {
                continue;
            }
            let text = fs::read_to_string(&path).expect("read source");
            total += text.matches(NEEDLE).count();
        }
    }
    total
}

/// Counts per crate directory, crates with none left out.
pub fn measure(crates: &Path) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for entry in fs::read_dir(crates).expect("read crates dir").flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let n = count_in(&path);
        if n > 0 {
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .expect("crate dir name")
                .to_string();
            counts.insert(name, n);
        }
    }
    counts
}

#[test]
fn expose_calls_match_the_pin() {
    let measured = measure(&crates_dir());
    let pinned: BTreeMap<String, usize> = PINNED
        .iter()
        .map(|(name, n)| ((*name).to_string(), *n))
        .collect();
    assert_eq!(
        measured, pinned,
        "`.expose()` calls changed. Each one is a place a plain value leaves \
         its Secret. Review the new call, then update PINNED in \
         crates/secret/tests/expose_pin.rs"
    );
}

/// The counter finds a call it should, so a green pin is not an empty scan.
#[test]
fn the_counter_sees_a_planted_call() {
    let dir = std::env::temp_dir().join(format!("expose-pin-{}", std::process::id()));
    let src = dir.join("planted").join("src");
    fs::create_dir_all(&src).expect("make dir");
    fs::write(
        src.join("lib.rs"),
        "fn f(s: &Secret) -> &str { s.expose() }\nfn g(s: &Secret) { let _ = s.expose(); }\n",
    )
    .expect("write");
    fs::write(src.join("notes.txt"), "s.expose()").expect("write");
    let measured = measure(&dir);
    fs::remove_dir_all(&dir).expect("clean up");
    assert_eq!(measured.get("planted"), Some(&2));
}
