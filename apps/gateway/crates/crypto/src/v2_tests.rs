//! The Rust half of the v2 contract. The TypeScript twin is
//! `packages/api/src/lib/ciphertext-v2.test.ts`, and both read
//! `packages/api/src/lib/ciphertext-v2.fixture.json`.

use base64::Engine;
use ring::aead;
use serde::Deserialize;

use super::owners::TEST_OWNER;
use super::v2::test_seal::seal_local;
use super::v2::{is_versioned, local_key_id, parse_v2, CiphertextOwner, V2Error};
use super::{CryptoService, WriteFormat};

/// Five `..` from apps/gateway/crates/crypto/src/ reach the repo root.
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

impl Owner {
    fn borrow(&self) -> CiphertextOwner<'_> {
        CiphertextOwner {
            org_id: &self.org_id,
            table: &self.table,
            row_id: &self.row_id,
            column: &self.column,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    iv_hex: String,
    plaintext: String,
    owner: Owner,
    expected: String,
}

#[derive(Deserialize)]
struct WrongOwner {
    field: String,
    owner: Owner,
}

#[derive(Deserialize)]
struct Legacy {
    value: String,
    plaintext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    key_b64: String,
    key_id: String,
    cases: Vec<Case>,
    wrong_owner_case: usize,
    wrong_owners: Vec<WrongOwner>,
    legacy_three_part: Legacy,
    sealed_without_key_id: Unbound,
    swapped_key_id: SwappedKeyId,
    additional_data: Vec<AadCase>,
    no_two_inputs_alike: Vec<AadInput>,
}

/// A value sealed as this format first was: the owner, no key id.
#[derive(Deserialize)]
struct Unbound {
    case: usize,
    value: String,
}

/// A case whose label was changed to another well-formed id.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwappedKeyId {
    case: usize,
    to_key_id: String,
}

/// The exact additional data for a key id and an owner.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AadCase {
    key_id: String,
    owner: Owner,
    expected: String,
}

/// An input of the additional data: a key id and an owner.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AadInput {
    key_id: String,
    owner: Owner,
}

fn fixture() -> Fixture {
    serde_json::from_str(FIXTURE).expect("parse ciphertext-v2.fixture.json")
}

fn key_bytes(f: &Fixture) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(&f.key_b64)
        .expect("decode key")
}

fn service(f: &Fixture) -> CryptoService {
    CryptoService::from_base64_key(&f.key_b64).expect("service")
}

fn iv(hex_iv: &str) -> [u8; 12] {
    hex::decode(hex_iv)
        .expect("iv hex")
        .try_into()
        .expect("12-byte iv")
}

#[test]
fn the_key_is_named_by_its_hash() {
    let f = fixture();
    assert_eq!(local_key_id(&key_bytes(&f)), f.key_id);
}

#[test]
fn each_case_seals_to_the_exact_string() {
    let f = fixture();
    let key = key_bytes(&f);
    for c in &f.cases {
        assert_eq!(
            seal_local(&key, iv(&c.iv_hex), &c.plaintext, &c.owner.borrow()),
            c.expected,
            "case {}",
            c.name
        );
    }
}

#[tokio::test]
async fn each_case_opens_to_its_plaintext() {
    let f = fixture();
    let svc = service(&f);
    for c in &f.cases {
        assert!(is_versioned(&c.expected));
        let opened = svc
            .open_stored(&c.expected, &c.owner.borrow())
            .await
            .expect("open");
        assert_eq!(opened, c.plaintext.as_str(), "case {}", c.name);
    }
}

#[tokio::test]
async fn each_owner_field_changed_alone_fails() {
    let f = fixture();
    let svc = service(&f);
    let target = &f.cases[f.wrong_owner_case];
    let mut fields: Vec<&str> = f.wrong_owners.iter().map(|w| w.field.as_str()).collect();
    fields.sort_unstable();
    assert_eq!(fields, ["column", "orgId", "rowId", "table"]);
    for w in &f.wrong_owners {
        let err = svc
            .open_stored(&target.expected, &w.owner.borrow())
            .await
            .expect_err("a wrong owner must fail");
        assert_eq!(
            err.downcast_ref::<V2Error>(),
            Some(&V2Error::OpenFailed),
            "field {}",
            w.field
        );
    }
}

#[tokio::test]
async fn the_old_three_part_value_still_opens() {
    let f = fixture();
    let svc = service(&f);
    let owner = f.cases[0].owner.borrow();
    let legacy = &f.legacy_three_part;
    assert!(!is_versioned(&legacy.value));
    assert_eq!(
        svc.decrypt(&legacy.value, &owner).await.expect("decrypt"),
        legacy.plaintext.as_str()
    );
    assert_eq!(
        svc.open_stored(&legacy.value, &owner).await.expect("open"),
        legacy.plaintext.as_str()
    );
}

#[tokio::test]
async fn an_unknown_key_id_or_version_is_named_and_the_value_is_not() {
    let f = fixture();
    let svc = service(&f);
    let target = &f.cases[0];
    let owner = target.owner.borrow();
    let body = target.expected.rsplit('.').next().expect("body");

    let other_key = target.expected.replace(&f.key_id, "l00000000");
    let err = svc
        .open_stored(&other_key, &owner)
        .await
        .expect_err("unknown id");
    assert_eq!(err.to_string(), "unknown ciphertext key id l00000000");

    let envelope_id = target.expected.replace(&f.key_id, "k1");
    let err = svc
        .open_stored(&envelope_id, &owner)
        .await
        .expect_err("no envelope backend");
    assert_eq!(err.to_string(), "unknown ciphertext key id k1");

    let v3 = target.expected.replacen("v2.", "v3.", 1);
    let err = svc.open_stored(&v3, &owner).await.expect_err("v3");
    assert_eq!(err.to_string(), "unsupported ciphertext version v3");

    for e in [other_key, envelope_id, v3] {
        let msg = svc
            .open_stored(&e, &owner)
            .await
            .expect_err("fails")
            .to_string();
        assert!(!msg.contains(body), "an error must not hold the value");
    }
}

#[tokio::test]
async fn decrypt_opens_v2_for_its_owner_only() {
    let f = fixture();
    let svc = service(&f);
    for c in &f.cases {
        assert_eq!(
            svc.decrypt(&c.expected, &c.owner.borrow())
                .await
                .expect("open"),
            c.plaintext.as_str()
        );
    }
    let target = &f.cases[f.wrong_owner_case];
    let wrong = f.wrong_owners[0].owner.borrow();
    assert!(svc.decrypt(&target.expected, &wrong).await.is_err());
}

#[tokio::test]
async fn a_malformed_owner_is_refused_on_every_call() {
    let f = fixture();
    let svc = service(&f);
    let legacy = &f.legacy_three_part;
    for owner in [
        CiphertextOwner {
            org_id: "",
            ..TEST_OWNER
        },
        CiphertextOwner {
            row_id: "r|x",
            ..TEST_OWNER
        },
    ] {
        assert!(svc.encrypt("x", &owner).await.is_err());
        assert!(svc.decrypt(&legacy.value, &owner).await.is_err());
    }
}

#[tokio::test]
async fn by_default_encrypt_writes_v2_bound_to_its_owner() {
    let f = fixture();
    let svc = service(&f);
    assert_eq!(svc.write_format(), WriteFormat::V2);
    let sealed = svc.encrypt("x", &TEST_OWNER).await.expect("encrypt");

    assert!(is_versioned(&sealed));
    assert!(!sealed.contains(':'));
    let parsed = parse_v2(&sealed).expect("a v2 value");
    assert_eq!(parsed.key_id, f.key_id, "it names the key that sealed it");
    // iv (12) + one byte of ciphertext + tag (16).
    assert_eq!(parsed.body.len(), 12 + 1 + 16);

    assert_eq!(svc.decrypt(&sealed, &TEST_OWNER).await.expect("open"), "x");
    assert_eq!(
        svc.open_stored(&sealed, &TEST_OWNER).await.expect("open"),
        "x"
    );

    // Each owner field changed alone refuses the value.
    let others = [
        CiphertextOwner {
            org_id: "other",
            ..TEST_OWNER
        },
        CiphertextOwner {
            table: "other",
            ..TEST_OWNER
        },
        CiphertextOwner {
            row_id: "other",
            ..TEST_OWNER
        },
        CiphertextOwner {
            column: "other",
            ..TEST_OWNER
        },
    ];
    for other in others {
        assert!(
            svc.decrypt(&sealed, &other).await.is_err(),
            "opened for {}",
            other.aad(&f.key_id).expect("owner")
        );
    }
}

#[tokio::test]
async fn a_v2_write_opens_through_the_fixture_reader() {
    // What the writer makes, the pinned reader opens: the same `open_local`
    // every fixture case goes through, so a v2 write is the fixture's
    // format and not merely something this service can read back.
    let f = fixture();
    let svc = service(&f);
    for c in &f.cases {
        let owner = c.owner.borrow();
        let sealed = svc.encrypt(&c.plaintext, &owner).await.expect("encrypt");
        let parsed = parse_v2(&sealed).expect("a v2 value");
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes(&f)).expect("key"),
        );
        assert_eq!(
            super::v2::open_sealed(&key, parsed.key_id, &parsed.body, &owner).expect("open"),
            c.plaintext.as_str(),
            "{}",
            c.name
        );
    }
}

#[tokio::test]
async fn two_v2_writes_of_one_value_differ() {
    // A fresh IV each time: equal plaintexts must not give equal values.
    let f = fixture();
    let svc = service(&f);
    let a = svc.encrypt("x", &TEST_OWNER).await.expect("encrypt");
    let b = svc.encrypt("x", &TEST_OWNER).await.expect("encrypt");
    assert_ne!(a, b);
    let iv = |s: &str| parse_v2(s).expect("v2").body[..12].to_vec();
    assert_ne!(iv(&a), iv(&b));
}

#[tokio::test]
async fn the_v1_setting_writes_the_old_form() {
    let f = fixture();
    let svc = service(&f).with_write_format(WriteFormat::V1);
    let sealed = svc.encrypt("x", &TEST_OWNER).await.expect("encrypt");
    assert_eq!(sealed.split(':').count(), 3);
    assert!(!is_versioned(&sealed));
    // The old form was never bound to an owner.
    let other = CiphertextOwner {
        row_id: "other",
        ..TEST_OWNER
    };
    assert_eq!(svc.decrypt(&sealed, &other).await.expect("open"), "x");
}

#[tokio::test]
async fn every_format_opens_under_either_setting() {
    // The setting picks what is written and never what is read: a fixture
    // v2 value, the fixture's old value, and a fresh write of each format
    // all open on a service started with either setting.
    let f = fixture();
    let legacy = &f.legacy_three_part;
    let mut fresh = Vec::new();
    for writer in [WriteFormat::V2, WriteFormat::V1] {
        let svc = service(&f).with_write_format(writer);
        fresh.push(svc.encrypt("fresh", &TEST_OWNER).await.expect("encrypt"));
    }
    for reader in [WriteFormat::V2, WriteFormat::V1] {
        let svc = service(&f).with_write_format(reader);
        for c in &f.cases {
            assert_eq!(
                svc.decrypt(&c.expected, &c.owner.borrow())
                    .await
                    .expect("v2 fixture"),
                c.plaintext.as_str(),
                "{reader:?}"
            );
        }
        assert_eq!(
            svc.decrypt(&legacy.value, &TEST_OWNER)
                .await
                .expect("old fixture"),
            legacy.plaintext.as_str(),
            "{reader:?}"
        );
        for sealed in &fresh {
            assert_eq!(
                svc.decrypt(sealed, &TEST_OWNER).await.expect("fresh"),
                "fresh",
                "{reader:?}"
            );
        }
        // And the owner check holds under either setting.
        let target = &f.cases[f.wrong_owner_case];
        let wrong = f.wrong_owners[0].owner.borrow();
        assert!(
            svc.decrypt(&target.expected, &wrong).await.is_err(),
            "{reader:?}"
        );
    }
}

#[test]
fn malformed_values_fail_cleanly() {
    assert_eq!(parse_v2("abc:def:ghi").err(), Some(V2Error::NotVersioned));
    assert!(matches!(parse_v2("v2.l1.a.b"), Err(V2Error::Malformed(_))));
    assert!(matches!(parse_v2("v2.X1.abcd"), Err(V2Error::Malformed(_))));
    assert!(matches!(parse_v2("v2.l1.ab+/"), Err(V2Error::Malformed(_))));
    assert!(matches!(parse_v2("v2.l1."), Err(V2Error::Malformed(_))));
    // The same canonical-encoding cases the TypeScript reader refuses.
    assert!(matches!(parse_v2("v2.l1.AB"), Err(V2Error::Malformed(_))));
    assert!(matches!(
        parse_v2("v2.l1.AAAAA"),
        Err(V2Error::Malformed(_))
    ));
    assert_eq!(parse_v2("v2.l1.AA").expect("parse").body, vec![0]);
}

#[test]
fn a_short_body_fails_without_panicking() {
    let key =
        aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, &[7u8; 32]).expect("key"));
    let owner = CiphertextOwner {
        org_id: "o",
        table: "t",
        row_id: "r",
        column: "c",
    };
    for len in [0, 1, 27] {
        assert!(matches!(
            super::v2::open_sealed(&key, "l00000000", &vec![0u8; len], &owner),
            Err(V2Error::Malformed(_))
        ));
    }
    assert!(super::v2::split_envelope_body(&[0, 5, 1]).is_err());
    assert!(super::v2::split_envelope_body(&[0, 0]).is_err());
}

#[test]
fn an_owner_with_an_empty_field_or_a_separator_is_refused() {
    let ok = CiphertextOwner {
        org_id: "o",
        table: "t",
        row_id: "r",
        column: "c",
    };
    assert!(ok.check().is_ok());
    assert!(ok.aad("l00000000").is_ok());
    for bad in [
        CiphertextOwner { org_id: "", ..ok },
        CiphertextOwner {
            row_id: "r|col=x",
            ..ok
        },
        CiphertextOwner { column: "", ..ok },
    ] {
        assert_eq!(bad.check(), Err(V2Error::BadOwner));
        assert_eq!(bad.aad("l00000000"), Err(V2Error::BadOwner));
    }
}

#[test]
fn the_additional_data_is_the_exact_string_for_a_key_id_and_an_owner() {
    let f = fixture();
    assert!(!f.additional_data.is_empty());
    for c in &f.additional_data {
        assert_eq!(
            c.owner.borrow().aad(&c.key_id).expect("aad"),
            c.expected,
            "key id {}",
            c.key_id
        );
    }
}

#[test]
fn a_key_id_that_could_break_the_string_is_refused() {
    let ok = CiphertextOwner {
        org_id: "o",
        table: "t",
        row_id: "r",
        column: "c",
    };
    // The separator, the `=` of a field, an upper case letter, a wrong
    // first letter, empty, and too long: none is a key id, so none can
    // reach the string.
    for bad in [
        "",
        "l",
        "x1",
        "L1",
        "l1|org=o",
        "k1=k2",
        "k 1",
        "k1.",
        "k12345678901234567",
    ] {
        assert!(
            matches!(ok.aad(bad), Err(V2Error::Malformed(_))),
            "key id {bad:?}"
        );
    }
}

#[test]
fn no_two_inputs_build_the_same_additional_data() {
    // Crafted fields that try to look like another input: a `=` or a field
    // name inside a value, and values moved from one field to the next.
    // Every one is a valid input (no `|`), and every string is different.
    let f = fixture();
    assert!(f.no_two_inputs_alike.len() >= 6);
    let mut seen = std::collections::BTreeMap::new();
    for (i, input) in f.no_two_inputs_alike.iter().enumerate() {
        let aad = input
            .owner
            .borrow()
            .aad(&input.key_id)
            .expect("valid input");
        // Six parts always (the format name and five fields): the
        // separator is in no field.
        assert_eq!(aad.split('|').count(), 6, "input {i}");
        if let Some(earlier) = seen.insert(aad.clone(), i) {
            panic!("inputs {earlier} and {i} build the same string: {aad}");
        }
    }
}

#[tokio::test]
async fn a_label_swapped_to_another_id_fails_at_the_seal() {
    // The service's own id compare refuses a changed label first. This
    // test goes under it, to the open itself, with the right key: the seal
    // covers the label, so it fails there too.
    let f = fixture();
    let c = &f.cases[f.swapped_key_id.case];
    let owner = c.owner.borrow();
    let key = aead::LessSafeKey::new(
        aead::UnboundKey::new(&aead::AES_256_GCM, &key_bytes(&f)).expect("key"),
    );
    let value = parse_v2(&c.expected).expect("parse");
    assert_eq!(value.key_id, f.key_id);
    assert_ne!(f.swapped_key_id.to_key_id, f.key_id);

    assert_eq!(
        super::v2::open_sealed(&key, value.key_id, &value.body, &owner)
            .expect("its own label opens"),
        c.plaintext.as_str()
    );
    assert_eq!(
        super::v2::open_sealed(&key, &f.swapped_key_id.to_key_id, &value.body, &owner).err(),
        Some(V2Error::OpenFailed)
    );

    // And through the service, the outer check still names the id.
    let swapped = c.expected.replacen(
        &format!("v2.{}.", f.key_id),
        &format!("v2.{}.", f.swapped_key_id.to_key_id),
        1,
    );
    let err = service(&f)
        .open_stored(&swapped, &owner)
        .await
        .expect_err("swapped");
    assert_eq!(
        err.downcast_ref::<V2Error>(),
        Some(&V2Error::UnknownKeyId(f.swapped_key_id.to_key_id.clone()))
    );
}

#[tokio::test]
async fn a_value_sealed_without_the_key_id_does_not_open() {
    let f = fixture();
    let unbound = &f.sealed_without_key_id;
    let c = &f.cases[unbound.case];
    assert_ne!(unbound.value, c.expected);
    let err = service(&f)
        .open_stored(&unbound.value, &c.owner.borrow())
        .await
        .expect_err("the old shape of this format must fail");
    assert_eq!(err.downcast_ref::<V2Error>(), Some(&V2Error::OpenFailed));
}
