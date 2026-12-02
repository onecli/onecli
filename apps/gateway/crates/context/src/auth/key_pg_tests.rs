//! Keys on the gateway's browser routes, against REAL
//! PostgreSQL: which families are refused before any lookup, how an old key
//! is found by its hashed row, and what a log line may say about a key.
//!
//! Gated on `GATEWAY_TEST_DATABASE_URL` like the other gateway DB tests:
//!
//!   GATEWAY_TEST_DATABASE_URL=postgres://… cargo test -p context key_pg

use std::time::Duration;

use super::*;

const PEPPER: &str = "browser-key-pg-pepper-0123456789abcdefghijklmno";
const EARLIER: &str = "browser-key-pg-earlier-0123456789abcdefghijklmn";
const BODY: &str = "0000000000000000000000000000000000000000000";

async fn test_pool() -> Option<PgPool> {
    let Ok(url) = std::env::var("GATEWAY_TEST_DATABASE_URL") else {
        assert!(
            std::env::var("CI").is_err(),
            "GATEWAY_TEST_DATABASE_URL must be set in CI: the gateway key DB tests must not silently skip"
        );
        eprintln!("skipping: GATEWAY_TEST_DATABASE_URL unset");
        return None;
    };
    Some(
        db::create_pool(&url)
            .await
            .expect("connect to test database"),
    )
}

async fn exec(pool: &PgPool, sql: &str, binds: &[&str]) {
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query.execute(pool).await.unwrap();
}

async fn reset(pool: &PgPool, p: &str) {
    let like = format!("{p}%");
    for sql in [
        // A personal vault's person key is RESTRICT: free the users first.
        "UPDATE vaults SET personal_user_id = NULL WHERE id LIKE $1",
        "DELETE FROM managing_keys WHERE id LIKE $1",
        "DELETE FROM organization_members WHERE organization_id LIKE $1",
        "DELETE FROM users WHERE id LIKE $1",
        "DELETE FROM vaults WHERE id LIKE $1",
        "DELETE FROM organizations WHERE id LIKE $1",
    ] {
        exec(pool, sql, &[&like]).await;
    }
}

/// One organization with a vault and an active member. Returns
/// `(organization, vault, user)`.
async fn world(pool: &PgPool, p: &str) -> (String, String, String) {
    let (org, vault, user) = (format!("{p}org"), format!("{p}v"), format!("{p}user"));
    organization(pool, &org).await;
    workspace(pool, &vault, &org).await;
    exec(
        pool,
        "INSERT INTO users (id, email, external_auth_id, updated_at)
         VALUES ($1, $1 || '@example.test', $1, now())",
        &[&user],
    )
    .await;
    member(pool, &org, &user).await;
    (org, vault, user)
}

async fn organization(pool: &PgPool, id: &str) {
    exec(
        pool,
        "INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $1, $1, now())",
        &[id],
    )
    .await;
}

async fn workspace(pool: &PgPool, id: &str, org: &str) {
    exec(
        pool,
        "INSERT INTO vaults (id, name, organization_id, updated_at) VALUES ($1, $1, $2, now())",
        &[id, org],
    )
    .await;
}

async fn member(pool: &PgPool, org: &str, user: &str) {
    exec(
        pool,
        "INSERT INTO organization_members (organization_id, user_id, user_email, role)
         VALUES ($1, $2, $2 || '@example.test', 'owner')",
        &[org, user],
    )
    .await;
}

/// A `managing_keys` row holding `token`'s hash under `pepper`.
#[allow(clippy::too_many_arguments)] // One row's columns, in a test helper.
async fn hashed_key(
    pool: &PgPool,
    id: &str,
    token: &str,
    pepper: &str,
    org: &str,
    user: &str,
    created_via: &str,
    legacy_workspace: Option<&str>,
) {
    let hash = CredentialHasher::new(pepper, "")
        .hash(token)
        .expect("a hash");
    sqlx::query(
        "INSERT INTO managing_keys
           (id, organization_id, user_id, secret_hash, name, permissions, created_via, legacy_workspace_id)
         VALUES ($1, $2, $3, $4, $1, ARRAY['manage'], $5, $6)",
    )
    .bind(id)
    .bind(org)
    .bind(user)
    .bind(hash)
    .bind(created_via)
    .bind(legacy_workspace)
    .execute(pool)
    .await
    .unwrap();
}

fn bearer(token: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers
}

fn with_workspace(mut headers: HeaderMap, workspace: &str) -> HeaderMap {
    headers.insert("x-workspace-id", workspace.parse().unwrap());
    headers
}

/// 64 lowercase hex characters that differ per tag: the tag's bytes in hex,
/// padded with `a`. An old key is exactly a prefix and 64 hex characters.
fn hex64(tag: &str) -> String {
    let hex: String = tag.bytes().map(|b| format!("{b:02x}")).collect();
    assert!(hex.len() <= 64, "tag too long: {tag}");
    format!("{hex:a<64}")
}

fn old_key(tag: &str) -> String {
    let key = format!("oc_{}", hex64(tag));
    assert!(credentials::is_old_key_shape(&key));
    key
}

fn old_org_key(tag: &str) -> String {
    let key = format!("oc_org_{}", hex64(tag));
    assert!(credentials::is_old_key_shape(&key));
    key
}

async fn ok(pool: &PgPool, hasher: &CredentialHasher, headers: &HeaderMap) -> ApiKeyAuth {
    match key_auth(pool, hasher, headers).await {
        Ok(Some(auth)) => auth,
        Ok(None) => panic!("went to session auth"),
        Err(e) => panic!("refused: {e}"),
    }
}

async fn refused(pool: &PgPool, hasher: &CredentialHasher, headers: &HeaderMap) -> bool {
    match key_auth(pool, hasher, headers).await {
        Err(e) => {
            // One body for every refusal: none can be told apart.
            assert_eq!(e.0, "invalid API key");
            true
        }
        Ok(_) => false,
    }
}

async fn stored_hash(pool: &PgPool, id: &str) -> String {
    let (hash,): (String,) = sqlx::query_as("SELECT secret_hash FROM managing_keys WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
    hash
}

/// An agent's credential, a connect token and a managing key are refused on
/// the browser routes BEFORE any lookup. The database here holds a row for
/// each that a lookup by hash WOULD find: an old key's row with the very
/// token's hash. So the refusal does not come from a missing row.
#[tokio::test]
async fn key_pg_refuses_agent_connect_and_managing_families_before_any_lookup() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-fam-";
    reset(&pool, p).await;
    let (org, vault, user) = world(&pool, p).await;
    let hasher = CredentialHasher::new(PEPPER, "");

    let families = [
        ("agent", format!("oc_agent_famagentaaaa_{BODY}")),
        ("connect", format!("oc_connect_famconnectaa_{BODY}")),
        ("key", format!("oc_key_famkeyaaaaaa_{BODY}")),
    ];
    for (name, token) in &families {
        hashed_key(
            &pool,
            &format!("{p}hashed-{name}"),
            token,
            PEPPER,
            &org,
            &user,
            "migrated",
            Some(&vault),
        )
        .await;
        // The trap is real: asked directly, the lookup finds its row.
        assert!(
            db::find_managing_key_by_hash(&pool, &hasher.hash_candidates(token))
                .await
                .unwrap()
                .is_some(),
            "{name}: hashed trap"
        );
        // The door never reaches it, with or without a workspace header.
        assert!(
            refused(&pool, &hasher, &bearer(token)).await,
            "a {name} credential was accepted on a browser route"
        );
        assert!(
            refused(&pool, &hasher, &with_workspace(bearer(token), &vault)).await,
            "a {name} credential was accepted with a workspace header"
        );
        // Nor does the key check itself: only a token of exactly the old
        // shape is ever hashed and looked up.
        assert!(
            validate_api_key(&pool, &hasher, token, &HeaderMap::new())
                .await
                .is_err(),
            "{name}: a token that is not the old shape was looked up"
        );
    }

    // A real managing key (made by the API, found by its id there) is
    // refused too: this gateway accepts none.
    let managing = format!("oc_key_famrealkeyaa_{BODY}");
    hashed_key(
        &pool,
        &format!("{p}real"),
        &managing,
        PEPPER,
        &org,
        &user,
        "api",
        None,
    )
    .await;
    assert!(refused(&pool, &hasher, &bearer(&managing)).await);

    // Positive control: an old key in the same table is accepted.
    let old = old_key("famold");
    hashed_key(
        &pool,
        &format!("{p}hashed-old"),
        &old,
        PEPPER,
        &org,
        &user,
        "migrated",
        Some(&vault),
    )
    .await;
    assert_eq!(
        ok(&pool, &hasher, &bearer(&old)).await.workspace_id,
        Some(vault)
    );

    reset(&pool, p).await;
}

#[tokio::test]
async fn key_pg_reads_an_old_key_from_its_hashed_row() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-mov-";
    reset(&pool, p).await;
    let (org, vault, user) = world(&pool, p).await;
    let hasher = CredentialHasher::new(PEPPER, "");

    // An old `oc_` key: a hashed row.
    let (key_id, key) = (format!("{p}ws"), old_key("movws"));
    hashed_key(
        &pool,
        &key_id,
        &key,
        PEPPER,
        &org,
        &user,
        "migrated",
        Some(&vault),
    )
    .await;
    let auth = ok(&pool, &hasher, &bearer(&key)).await;
    assert_eq!(auth.user_id, user);
    assert_eq!(auth.workspace_id.as_deref(), Some(vault.as_str()));
    // A workspace key: no organization scope.
    assert_eq!(auth.organization_id, None);
    // The log label names the row, and holds no part of the key.
    assert_eq!(auth.auth_method, format!("api_key:{key_id}"));
    // It stays on its one workspace, whatever the header asks for.
    let other_vault = format!("{p}v2");
    workspace(&pool, &other_vault, &org).await;
    let pinned = ok(&pool, &hasher, &with_workspace(bearer(&key), &other_vault)).await;
    assert_eq!(pinned.workspace_id.as_deref(), Some(vault.as_str()));

    // An old `oc_org_` key.
    let (org_key_id, org_key) = (format!("{p}org-key"), old_org_key("movorg"));
    hashed_key(
        &pool,
        &org_key_id,
        &org_key,
        PEPPER,
        &org,
        &user,
        "migrated",
        None,
    )
    .await;
    let auth = ok(&pool, &hasher, &bearer(&org_key)).await;
    assert_eq!(auth.organization_id.as_deref(), Some(org.as_str()));
    assert_eq!(auth.workspace_id, None);
    assert_eq!(auth.auth_method, format!("org_api_key:{org_key_id}"));
    let named = ok(&pool, &hasher, &with_workspace(bearer(&org_key), &vault)).await;
    assert_eq!(named.workspace_id.as_deref(), Some(vault.as_str()));
    // A workspace of another organization: refused.
    let foreign_org = format!("{p}foreign-org");
    let foreign_vault = format!("{p}foreign-v");
    organization(&pool, &foreign_org).await;
    workspace(&pool, &foreign_vault, &foreign_org).await;
    assert!(
        refused(
            &pool,
            &hasher,
            &with_workspace(bearer(&org_key), &foreign_vault)
        )
        .await
    );

    // The wrong token, the wrong pepper, no pepper: each refused.
    assert!(refused(&pool, &hasher, &bearer(&old_key("movother"))).await);
    for (current, old) in [
        (EARLIER, ""),
        ("", ""),
        ("too-short", ""),
        // An earlier value alone is not a pepper.
        ("", PEPPER),
    ] {
        let other = CredentialHasher::new(current, old);
        assert!(
            refused(&pool, &other, &bearer(&key)).await,
            "{current:?}/{old:?}"
        );
        assert!(
            refused(&pool, &other, &bearer(&org_key)).await,
            "{current:?}/{old:?}"
        );
    }

    // The person leaves the organization: both keys stop at once.
    exec(
        &pool,
        "UPDATE organization_members SET status = 'suspended' WHERE user_id = $1",
        &[&user],
    )
    .await;
    assert!(refused(&pool, &hasher, &bearer(&key)).await);
    assert!(refused(&pool, &hasher, &bearer(&org_key)).await);
    exec(
        &pool,
        "UPDATE organization_members SET status = 'active' WHERE user_id = $1",
        &[&user],
    )
    .await;
    assert!(key_auth(&pool, &hasher, &bearer(&key)).await.is_ok());
    exec(
        &pool,
        "DELETE FROM organization_members WHERE user_id = $1",
        &[&user],
    )
    .await;
    assert!(refused(&pool, &hasher, &bearer(&key)).await);
    assert!(refused(&pool, &hasher, &bearer(&org_key)).await);

    reset(&pool, p).await;
}

/// Each way a hashed row can be unusable: the key is refused. There is no
/// other place a key is read from, so nothing can stand in for the row.
#[tokio::test]
async fn key_pg_a_hashed_row_that_is_not_usable_is_refused() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-bad-";
    reset(&pool, p).await;
    let (org, vault, user) = world(&pool, p).await;
    let hasher = CredentialHasher::new(PEPPER, "");
    let foreign_org = format!("{p}foreign-org");
    let foreign_vault = format!("{p}foreign-v");
    organization(&pool, &foreign_org).await;
    workspace(&pool, &foreign_vault, &foreign_org).await;
    // The person belongs to BOTH organizations, so the membership check
    // that follows would let the foreign workspace through: only the rule
    // that an old key stays in its own organization refuses it.
    member(&pool, &foreign_org, &user).await;

    struct Case {
        name: &'static str,
        legacy: Option<String>,
        after: &'static str,
    }
    let cases = [
        Case {
            name: "revoked",
            legacy: Some(vault.clone()),
            after: "UPDATE managing_keys SET revoked_at = (now() AT TIME ZONE 'utc') WHERE id = $1",
        },
        Case {
            name: "expired",
            legacy: Some(vault.clone()),
            after: "UPDATE managing_keys SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second' WHERE id = $1",
        },
        Case {
            name: "no-workspace",
            legacy: None,
            after: "SELECT $1",
        },
        Case {
            name: "foreign-workspace",
            legacy: Some(foreign_vault.clone()),
            after: "SELECT $1",
        },
    ];
    for case in &cases {
        let id = format!("{p}{}", case.name);
        let key = old_key(&format!("bad{}", case.name.replace('-', "")));
        hashed_key(
            &pool,
            &id,
            &key,
            PEPPER,
            &org,
            &user,
            "migrated",
            case.legacy.as_deref(),
        )
        .await;
        exec(&pool, case.after, &[&id]).await;
        assert!(
            refused(&pool, &hasher, &bearer(&key)).await,
            "{}: a row that is not usable was accepted",
            case.name
        );
        // Positive control: the same key on a row with none of these faults
        // is accepted, so the refusal came from the row and not the key.
        exec(&pool, "DELETE FROM managing_keys WHERE id = $1", &[&id]).await;
        hashed_key(
            &pool,
            &format!("{id}-good"),
            &key,
            PEPPER,
            &org,
            &user,
            "migrated",
            Some(&vault),
        )
        .await;
        assert!(
            key_auth(&pool, &hasher, &bearer(&key)).await.is_ok(),
            "{}",
            case.name
        );
    }

    // An expiry ahead is fine.
    let (ahead_id, ahead) = (format!("{p}ahead"), old_key("badahead"));
    hashed_key(
        &pool,
        &ahead_id,
        &ahead,
        PEPPER,
        &org,
        &user,
        "migrated",
        Some(&vault),
    )
    .await;
    exec(
        &pool,
        "UPDATE managing_keys SET expires_at = (now() AT TIME ZONE 'utc') + interval '1 hour' WHERE id = $1",
        &[&ahead_id],
    )
    .await;
    assert!(key_auth(&pool, &hasher, &bearer(&ahead)).await.is_ok());

    // A row that is not an old key's is never found by a hash, even when
    // the hash is an old-shaped token's: only old keys are read here.
    for via in ["api", "dashboard", "cli_login"] {
        let key = old_key(&format!("badvia{}", via.replace('_', "")));
        hashed_key(
            &pool,
            &format!("{p}via-{via}"),
            &key,
            PEPPER,
            &org,
            &user,
            via,
            Some(&vault),
        )
        .await;
        assert!(refused(&pool, &hasher, &bearer(&key)).await, "{via}");
    }

    reset(&pool, p).await;
}

#[tokio::test]
async fn key_pg_an_earlier_pepper_works_only_while_it_is_listed() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-rot-";
    reset(&pool, p).await;
    let (org, vault, user) = world(&pool, p).await;

    let (used_id, used) = (format!("{p}used"), old_key("rotused"));
    let (unused_id, unused) = (format!("{p}unused"), old_org_key("rotunused"));
    hashed_key(
        &pool,
        &used_id,
        &used,
        EARLIER,
        &org,
        &user,
        "migrated",
        Some(&vault),
    )
    .await;
    hashed_key(
        &pool, &unused_id, &unused, EARLIER, &org, &user, "migrated", None,
    )
    .await;
    let under_earlier = stored_hash(&pool, &used_id).await;

    // The earlier value is not listed: refused, and nothing is rewritten.
    let current_only = CredentialHasher::new(PEPPER, "");
    assert!(refused(&pool, &current_only, &bearer(&used)).await);
    assert_eq!(stored_hash(&pool, &used_id).await, under_earlier);

    // Listed: accepted, and stored again under the current pepper.
    let rotating = CredentialHasher::new(PEPPER, EARLIER);
    assert_eq!(
        ok(&pool, &rotating, &bearer(&used)).await.workspace_id,
        Some(vault)
    );
    let under_current = current_only.hash(&used).unwrap();
    let mut rehashed = false;
    for _ in 0..100 {
        if stored_hash(&pool, &used_id).await == under_current {
            rehashed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        rehashed,
        "the key was not stored again under the current pepper"
    );

    // Removed: the key used meanwhile still works, the other has stopped.
    assert!(key_auth(&pool, &current_only, &bearer(&used)).await.is_ok());
    assert!(refused(&pool, &current_only, &bearer(&unused)).await);
    // Put back, it works again.
    assert!(key_auth(&pool, &rotating, &bearer(&unused)).await.is_ok());

    reset(&pool, p).await;
}

/// A pool on the real database that has opened NO connection yet. Its size
/// stays 0 until something asks it for one, so the size after a call says
/// whether that call touched the database at all.
fn untouched_pool() -> Option<PgPool> {
    let url = std::env::var("GATEWAY_TEST_DATABASE_URL").ok()?;
    Some(
        sqlx::postgres::PgPoolOptions::new()
            .min_connections(0)
            .connect_lazy(&url)
            .expect("lazy pool"),
    )
}

/// One family on the browser routes: refused, and the pool never asked for
/// a connection. With and without a pepper, with and without a workspace
/// header, well-formed or only the prefix.
async fn refused_with_no_query(prefix: &str) {
    let Some(pool) = untouched_pool() else {
        assert!(std::env::var("CI").is_err(), "must not skip in CI");
        return;
    };
    for hasher in [
        CredentialHasher::new(PEPPER, EARLIER),
        CredentialHasher::disabled(),
    ] {
        for token in [format!("{prefix}abcdefgh2345_{BODY}"), prefix.to_string()] {
            for headers in [bearer(&token), with_workspace(bearer(&token), "any")] {
                assert!(refused(&pool, &hasher, &headers).await, "{prefix}");
            }
        }
    }
    assert_eq!(pool.size(), 0, "{prefix} reached the database");

    // Positive control, on the same pool: an old key does reach it.
    let hasher = CredentialHasher::new(PEPPER, "");
    assert!(refused(&pool, &hasher, &bearer(&old_key("noquery"))).await);
    assert!(pool.size() > 0, "the control never reached the database");
}

#[tokio::test]
async fn key_pg_an_agent_credential_is_refused_with_no_query() {
    refused_with_no_query("oc_agent_").await;
}

#[tokio::test]
async fn key_pg_a_connect_token_is_refused_with_no_query() {
    refused_with_no_query("oc_connect_").await;
}

#[tokio::test]
async fn key_pg_a_managing_key_is_refused_with_no_query() {
    refused_with_no_query("oc_key_").await;
}

/// A token with no hashed row is nobody's key, with or without a pepper:
/// no key is stored as it is, so there is nowhere else to find one. A key
/// that has a row is found only by a gateway that has the pepper.
#[tokio::test]
async fn key_pg_a_token_with_no_hashed_row_is_refused() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-pln-";
    reset(&pool, p).await;
    let (org, vault, user) = world(&pool, p).await;

    // The real shape, and a shorter one that is not an old key at all.
    let unknown = [
        old_key("plnws"),
        format!("oc_{p}short"),
        old_org_key("plnorg"),
        format!("oc_org_{p}short"),
    ];
    // One key of each kind that does have a row, as the control.
    let (known, known_org) = (old_key("plnknown"), old_org_key("plnknownorg"));
    hashed_key(
        &pool,
        &format!("{p}ws"),
        &known,
        PEPPER,
        &org,
        &user,
        "migrated",
        Some(&vault),
    )
    .await;
    hashed_key(
        &pool,
        &format!("{p}org"),
        &known_org,
        PEPPER,
        &org,
        &user,
        "migrated",
        None,
    )
    .await;

    let with_pepper = CredentialHasher::new(PEPPER, "");
    for hasher in [&with_pepper, &CredentialHasher::disabled()] {
        for token in &unknown {
            assert!(refused(&pool, hasher, &bearer(token)).await);
            assert!(refused(&pool, hasher, &with_workspace(bearer(token), &vault)).await);
        }
    }
    // The control: the keys that have a row are accepted with the pepper,
    // and refused without it.
    let auth = ok(&pool, &with_pepper, &bearer(&known)).await;
    assert_eq!(auth.workspace_id.as_deref(), Some(vault.as_str()));
    assert_eq!(auth.organization_id, None);
    let auth = ok(&pool, &with_pepper, &bearer(&known_org)).await;
    assert_eq!(auth.organization_id.as_deref(), Some(org.as_str()));
    for key in [&known, &known_org] {
        assert!(refused(&pool, &CredentialHasher::disabled(), &bearer(key)).await);
    }

    // No bearer, or one that is not ours: session auth, no key path.
    for headers in [HeaderMap::new(), bearer("eyJhbGciOiJSUzI1NiJ9.x.y")] {
        assert!(matches!(
            key_auth(&pool, &with_pepper, &headers).await,
            Ok(None)
        ));
    }

    reset(&pool, p).await;
}

/// A personal vault (`vaults.personal_user_id`) is its person's alone.
/// An old organization key acts as its person, so with `X-Workspace-Id` it
/// reaches that person's own personal vault and any vault that is no one's,
/// and never another person's: the same one refusal as an unknown key. The
/// liveness gate and the header-less pick answer the same way.
#[tokio::test]
async fn key_pg_an_org_key_never_reaches_another_persons_personal_vault() {
    let Some(pool) = test_pool().await else {
        return;
    };
    let p = "gwkey-pv-";
    reset(&pool, p).await;
    let (org, shared, user) = world(&pool, p).await;
    // A second owner of the same organization, with their own personal vault.
    let other = format!("{p}other");
    exec(
        &pool,
        "INSERT INTO users (id, email, external_auth_id, updated_at)
         VALUES ($1, $1 || '@example.test', $1, now())",
        &[&other],
    )
    .await;
    member(&pool, &org, &other).await;
    let (mine, theirs) = (format!("{p}v-mine"), format!("{p}v-theirs"));
    for (vault, person) in [(&mine, &user), (&theirs, &other)] {
        exec(
            &pool,
            "INSERT INTO vaults (id, name, organization_id, personal_user_id, updated_at)
             VALUES ($1, 'Personal', $2, $3, now())",
            &[vault, &org, person],
        )
        .await;
    }
    let key = old_org_key("pvorg");
    hashed_key(
        &pool,
        &format!("{p}org-key"),
        &key,
        PEPPER,
        &org,
        &user,
        "migrated",
        None,
    )
    .await;
    let hasher = CredentialHasher::new(PEPPER, "");

    // The key's person's own personal vault, and a vault that is no one's.
    for vault in [&mine, &shared] {
        let auth = ok(&pool, &hasher, &with_workspace(bearer(&key), vault)).await;
        assert_eq!(auth.workspace_id.as_deref(), Some(vault.as_str()));
    }
    // Another person's: refused, though the key's person owns the
    // organization and the vault is in it.
    assert!(db::verify_workspace_in_org(&pool, &theirs, &org)
        .await
        .unwrap());
    assert!(refused(&pool, &hasher, &with_workspace(bearer(&key), &theirs)).await);

    // The liveness gate itself: each person reaches their own and the
    // vault that is no one's, never the other's.
    for (person, own, foreign) in [(&user, &mine, &theirs), (&other, &theirs, &mine)] {
        assert!(db::user_can_access_workspace(&pool, person, own)
            .await
            .unwrap());
        assert!(db::user_can_access_workspace(&pool, person, &shared)
            .await
            .unwrap());
        assert!(!db::user_can_access_workspace(&pool, person, foreign)
            .await
            .unwrap());
    }
    // The internal routes ask the same gate.
    assert!(!person_may_use_workspace(&pool, &user, &theirs)
        .await
        .unwrap());

    // The header-less pick never lands on another person's personal vault,
    // even when it is the organization's oldest.
    exec(
        &pool,
        "UPDATE vaults SET created_at = now() - interval '1 day' WHERE id = $1",
        &[&theirs],
    )
    .await;
    let picked = db::find_default_workspace_id_by_user(&pool, &user)
        .await
        .unwrap()
        .expect("a pick");
    assert_ne!(picked, theirs);

    reset(&pool, p).await;
}
