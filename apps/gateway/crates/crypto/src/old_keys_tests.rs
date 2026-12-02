//! The Rust half of the old keys contract. The TypeScript twin is
//! `packages/api/src/lib/crypto-old-keys.test.ts`, and both read the
//! `oldKeys` block of `packages/api/src/lib/ciphertext-v2.fixture.json`.

use base64::Engine;
use serde::Deserialize;

use super::old_keys::parse_old_keys;
use super::v2::{local_key_id, V2Error};
use super::CryptoService;

const FIXTURE: &str =
    include_str!("../../../../../packages/api/src/lib/ciphertext-v2.fixture.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    org_id: String,
    table: String,
    row_id: String,
    column: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    plaintext: String,
    owner: Owner,
}

#[derive(Deserialize)]
struct Sealed {
    case: usize,
    expected: String,
}

#[derive(Deserialize)]
struct Accepted {
    setting: String,
    ids: Vec<String>,
}

#[derive(Deserialize)]
struct Refused {
    setting: String,
    current: bool,
    error: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OldKeys {
    key_b64: String,
    key_id: String,
    sealed: Sealed,
    accepted: Vec<Accepted>,
    refused: Vec<Refused>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    key_b64: String,
    cases: Vec<Case>,
    old_keys: OldKeys,
}

fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).expect("parse ciphertext-v2.fixture.json")
}

fn b64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .expect("base64")
}

fn owner(c: &Case) -> super::CiphertextOwner<'_> {
    super::CiphertextOwner {
        org_id: &c.owner.org_id,
        table: &c.owner.table,
        row_id: &c.owner.row_id,
        column: &c.owner.column,
    }
}

#[test]
fn the_old_key_is_named_by_its_hash() {
    let f = fixture();
    assert_eq!(local_key_id(&b64(&f.old_keys.key_b64)), f.old_keys.key_id);
}

#[test]
fn each_accepted_setting_gives_the_same_ids() {
    let f = fixture();
    let current = b64(&f.key_b64);
    for a in &f.old_keys.accepted {
        let ids: Vec<String> = parse_old_keys(Some(&a.setting), Some(&current))
            .expect("accepted")
            .into_iter()
            .map(|k| k.id)
            .collect();
        assert_eq!(ids, a.ids, "setting {:?}", a.setting);
    }
}

#[test]
fn each_refused_setting_is_refused_with_the_same_words() {
    let f = fixture();
    let current = b64(&f.key_b64);
    for r in &f.old_keys.refused {
        let cur = r.current.then_some(current.as_slice());
        let err = parse_old_keys(Some(&r.setting), cur)
            .err()
            .expect("refused");
        assert_eq!(err.to_string(), r.error);
        // Through the service too, when there is a current key.
        if r.current {
            let err = CryptoService::from_base64_keys(&f.key_b64, Some(&r.setting))
                .err()
                .expect("refused");
            assert_eq!(err.to_string(), r.error);
        }
    }
}

/// Every form a configured key could leak in: base64 of the whole key and
/// hex of it, for the current key and every entry of each refused setting.
fn key_forms(f: &Fixture) -> Vec<String> {
    let mut keys = vec![f.key_b64.clone(), f.old_keys.key_b64.clone()];
    for r in &f.old_keys.refused {
        keys.extend(r.setting.split(',').map(|e| e.trim().to_owned()));
    }
    let mut forms = Vec::new();
    for k in keys.into_iter().filter(|k| !k.is_empty()) {
        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&k) {
            forms.push(hex::encode(&bytes));
        }
        forms.push(k);
    }
    forms
}

/// Whether a message holds any configured key, in any form.
fn leaks(message: &str, forms: &[String]) -> bool {
    forms.iter().any(|form| message.contains(form.as_str()))
}

#[test]
fn no_refusal_holds_a_key_in_base64_or_hex() {
    let f = fixture();
    let current = b64(&f.key_b64);
    let forms = key_forms(&f);
    let mut hits = 0;
    for r in &f.old_keys.refused {
        let cur = r.current.then_some(current.as_slice());
        let msg = parse_old_keys(Some(&r.setting), cur)
            .err()
            .expect("refused")
            .to_string();
        hits += usize::from(leaks(&msg, &forms));
        // And as the gateway reports it at start, through the service.
        if r.current {
            let msg = CryptoService::from_base64_keys(&f.key_b64, Some(&r.setting))
                .err()
                .expect("refused")
                .to_string();
            hits += usize::from(leaks(&format!("{msg:#}"), &forms));
        }
    }
    assert_eq!(hits, 0);
}

#[test]
fn the_leak_check_finds_a_key_when_one_is_there() {
    // The control: a message that holds a key must be found, in each form.
    let f = fixture();
    let forms = key_forms(&f);
    let hex_key = hex::encode(b64(&f.old_keys.key_b64));
    assert!(leaks(&format!("bad entry {}", f.old_keys.key_b64), &forms));
    assert!(leaks(&format!("bad entry {hex_key}"), &forms));
}

#[tokio::test]
async fn a_value_under_an_old_key_opens_only_when_that_key_is_listed() {
    let f = fixture();
    let c = &f.cases[f.old_keys.sealed.case];
    let sealed = &f.old_keys.sealed.expected;
    assert!(sealed.starts_with(&format!("v2.{}.", f.old_keys.key_id)));

    let with_old =
        CryptoService::from_base64_keys(&f.key_b64, Some(&f.old_keys.key_b64)).expect("service");
    let opened = with_old.open_stored(sealed, &owner(c)).await.expect("open");
    assert_eq!(opened, c.plaintext.as_str());

    // Listed second, behind another old key: found by its id, not by place.
    let other = base64::engine::general_purpose::STANDARD.encode([3u8; 32]);
    let second = CryptoService::from_base64_keys(
        &f.key_b64,
        Some(&format!("{other},{}", f.old_keys.key_b64)),
    )
    .expect("service");
    let opened = second.open_stored(sealed, &owner(c)).await.expect("open");
    assert_eq!(opened, c.plaintext.as_str());

    let without = CryptoService::from_base64_key(&f.key_b64).expect("service");
    let err = without
        .open_stored(sealed, &owner(c))
        .await
        .expect_err("old key not listed");
    assert_eq!(
        err.downcast_ref::<V2Error>(),
        Some(&V2Error::UnknownKeyId(f.old_keys.key_id.clone()))
    );
}

#[tokio::test]
async fn an_old_key_opens_only_the_id_that_names_it() {
    // A value under the old key, relabelled with another listed id, fails:
    // the lookup is by id, never a try of each key.
    let f = fixture();
    let c = &f.cases[f.old_keys.sealed.case];
    let other = base64::engine::general_purpose::STANDARD.encode([3u8; 32]);
    let other_id = local_key_id(&[3u8; 32]);
    let svc = CryptoService::from_base64_keys(
        &f.key_b64,
        Some(&format!("{},{other}", f.old_keys.key_b64)),
    )
    .expect("service");
    let relabelled = f
        .old_keys
        .sealed
        .expected
        .replace(&f.old_keys.key_id, &other_id);
    let err = svc
        .open_stored(&relabelled, &owner(c))
        .await
        .expect_err("wrong key for the id");
    assert_eq!(err.downcast_ref::<V2Error>(), Some(&V2Error::OpenFailed));
}

#[tokio::test]
async fn new_values_are_sealed_under_the_current_key_only() {
    let f = fixture();
    let c = &f.cases[0];
    let svc =
        CryptoService::from_base64_keys(&f.key_b64, Some(&f.old_keys.key_b64)).expect("service");
    let current_id = local_key_id(&b64(&f.key_b64));
    assert_eq!(svc.current_local_key_id(), Some(current_id.as_str()));
    let stored = svc.encrypt(&c.plaintext, &owner(c)).await.expect("seal");
    assert!(stored.starts_with(&format!("v2.{current_id}.")));
}

#[tokio::test]
async fn an_old_three_part_value_opens_with_the_current_key_only() {
    // A 3-part value has no id. Under an old key it is refused, even with
    // that key listed: the old keys are never tried on it.
    let f = fixture();
    let c = &f.cases[0];
    let old_only = CryptoService::from_base64_key(&f.old_keys.key_b64)
        .expect("service")
        .with_write_format(super::WriteFormat::V1);
    let legacy = old_only
        .encrypt(&c.plaintext, &owner(c))
        .await
        .expect("seal");
    assert_eq!(legacy.split(':').count(), 3);
    let svc =
        CryptoService::from_base64_keys(&f.key_b64, Some(&f.old_keys.key_b64)).expect("service");
    assert!(svc.open_stored(&legacy, &owner(c)).await.is_err());
}
