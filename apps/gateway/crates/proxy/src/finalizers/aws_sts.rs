//! AWS STS AssumeRole — resolves temporary credentials via cross-account
//! role assumption, then signs requests with SigV4.
//!
//! Temporary credentials are cached per process, under every parameter
//! that went into the AssumeRole call. The external id is one of them: it is
//! what AWS checks to stop one customer's role being assumed for another, so
//! a cached answer may only serve a caller that presents the same one.

use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use aws_sdk_sts::Client as StsClient;
use dashmap::DashMap;
use tracing::info;

use super::aws_sigv4::{self, AwsCredentials};
use crate::body;

const EXPIRY_BUFFER_SECS: i64 = 300;

#[derive(Clone)]
struct CachedCredentials {
    creds: AwsCredentials,
    expires_at: i64,
}

/// Everything an AssumeRole call was made with. Two calls that differ in
/// any field may get different credentials, or a refusal, from AWS, so they
/// never share a cached answer.
#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    role_arn: String,
    external_id: String,
    region: String,
    organization_id: String,
    workspace_id: String,
    session_id: String,
}

/// Who a request is for, from the gateway's own context. Never read from
/// the request: a header is the caller's to set.
#[derive(Clone, Copy)]
pub struct Caller<'a> {
    pub organization_id: &'a str,
    pub workspace_id: &'a str,
    pub session_id: &'a str,
}

/// At most this many cached credentials per process. A full cache drops
/// what has expired, and if it is still full the caller is not cached (it
/// asks STS again next time) rather than the map growing.
const MAX_ENTRIES: usize = 4096;

static CACHE: LazyLock<DashMap<CacheKey, CachedCredentials>> = LazyLock::new(DashMap::new);

/// Keep `creds` for `key`, within [`MAX_ENTRIES`].
fn remember(
    cache: &DashMap<CacheKey, CachedCredentials>,
    max_entries: usize,
    key: CacheKey,
    creds: CachedCredentials,
    now: i64,
) {
    if cache.len() >= max_entries && !cache.contains_key(&key) {
        cache.retain(|_, entry| entry.expires_at > now);
        if cache.len() >= max_entries {
            return;
        }
    }
    cache.insert(key, creds);
}

fn now_epoch() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before UNIX epoch")
        .as_secs() as i64
}

/// Resolve temporary AWS credentials for an AssumeRole connection.
///
/// Checks the in-memory cache first. On cache miss or near-expiry,
/// calls STS AssumeRole and caches the result.
pub async fn resolve_credentials(
    role_arn: &str,
    external_id: &str,
    region: &str,
    caller: Caller<'_>,
) -> anyhow::Result<AwsCredentials> {
    let session_id = caller.session_id;
    let cache_key = CacheKey {
        role_arn: role_arn.to_string(),
        external_id: external_id.to_string(),
        region: region.to_string(),
        organization_id: caller.organization_id.to_string(),
        workspace_id: caller.workspace_id.to_string(),
        session_id: session_id.to_string(),
    };
    let now = now_epoch();

    // Check cache — drop the guard before any .await
    if let Some(entry) = CACHE.get(&cache_key) {
        if entry.expires_at - EXPIRY_BUFFER_SECS > now {
            return Ok(entry.creds.clone());
        }
    }

    let creds = assume_role(role_arn, external_id, region, session_id).await?;

    let now = now_epoch();
    remember(
        &CACHE,
        MAX_ENTRIES,
        cache_key,
        CachedCredentials {
            creds: creds.clone(),
            expires_at: now + 3600,
        },
        now,
    );

    Ok(creds)
}

async fn assume_role(
    role_arn: &str,
    external_id: &str,
    region: &str,
    session_id: &str,
) -> anyhow::Result<AwsCredentials> {
    let config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .region(aws_config::Region::new(region.to_string()))
        .load()
        .await;
    let client = StsClient::new(&config);

    let truncated_id: String = session_id.chars().take(32).collect();
    let session_name = format!("onecli-{truncated_id}");

    let resp = client
        .assume_role()
        .role_arn(role_arn)
        .external_id(external_id)
        .role_session_name(&session_name)
        .send()
        .await
        .with_context(|| format!("STS AssumeRole failed for {role_arn}"))?;

    let sts_creds = resp
        .credentials()
        .ok_or_else(|| anyhow::anyhow!("STS AssumeRole returned no credentials"))?;

    info!(
        role_arn = %role_arn,
        session_id = %session_id,
        "STS AssumeRole succeeded"
    );

    Ok(AwsCredentials {
        access_key_id: sts_creds.access_key_id().to_string(),
        secret_access_key: sts_creds.secret_access_key().to_string(),
        session_token: Some(sts_creds.session_token().to_string()),
        region: region.to_string(),
    })
}

/// The AssumeRole parameters carried on a request's internal headers.
///
/// The external ID is shown by `Debug` on purpose. AWS states it is not a
/// secret (anyone who can read the role sees it), and having it in a failure
/// log is what makes a misconfigured trust policy diagnosable.
///
/// There is no session policy here. Nothing stored sets one, so the only
/// source would be a header the agent sent, and the agent's `x-onecli-aws-*`
/// headers are dropped before injection (`forward.rs`).
#[derive(Debug)]
pub struct AssumeRoleParams {
    pub role_arn: String,
    pub external_id: String,
    pub region: String,
}

/// Read the AssumeRole parameters off the internal headers, removing them.
///
/// The external ID is REQUIRED, and that is the point of this function.
/// `sts:ExternalId` is what stops the confused-deputy problem: it is generated
/// per customer by us and pinned in their role's trust policy, so a role
/// assumed without it is a role assumed without the check the id exists for.
/// Injection only sets the header when the stored credential actually carries
/// the field (`connect.rs`), so "absent" means the credential is incomplete —
/// which is exactly when we must NOT proceed.
///
/// This is the same fail-closed law the rest of the pipeline follows: when a
/// required credential cannot be produced, nothing is injected and the request
/// fails, rather than going out with weaker authority than intended.
///
/// Headers are validated BEFORE any is removed, so a malformed request cannot
/// leave the map half-stripped (mirrors `aws_sigv4::extract_credentials`).
pub fn extract_assume_role_params(
    headers: &mut hyper::HeaderMap,
) -> anyhow::Result<AssumeRoleParams> {
    let role_arn = headers
        .get("x-onecli-aws-role-arn")
        .context("missing x-onecli-aws-role-arn header")?
        .to_str()
        .map_err(|_| anyhow::anyhow!("invalid UTF-8 in x-onecli-aws-role-arn header"))?
        .to_string();

    let external_id = headers
        .get("x-onecli-aws-external-id")
        .context(
            "missing x-onecli-aws-external-id header — refusing to assume the role without \
             the external ID that defends against the confused-deputy problem",
        )?
        .to_str()
        .map_err(|_| anyhow::anyhow!("invalid UTF-8 in x-onecli-aws-external-id header"))?
        .to_string();

    // An empty (or blank) value is the same failure wearing a different hat:
    // AWS documents ExternalId as min length 2, so this could only ever be a
    // rejected call or — worse, if that ever changed — an unprotected one.
    if external_id.trim().is_empty() {
        anyhow::bail!(
            "empty x-onecli-aws-external-id header — refusing to assume the role without \
             the external ID that defends against the confused-deputy problem"
        );
    }

    let region = headers
        .get("x-onecli-aws-assume-region")
        .and_then(|v| v.to_str().ok().map(|s| s.to_string()))
        .unwrap_or_else(|| "us-east-1".to_string());

    // Validated — now strip them, so none of ours reach the upstream.
    headers.remove("x-onecli-aws-role-arn");
    headers.remove("x-onecli-aws-external-id");
    headers.remove("x-onecli-aws-assume-region");

    Ok(AssumeRoleParams {
        role_arn,
        external_id,
        region,
    })
}

/// Sign an outgoing AWS request using AssumeRole credentials.
///
/// Extracts role ARN and external ID from internal headers, resolves
/// temporary credentials via STS, then signs the request with SigV4.
pub async fn finalize_request(
    host: &str,
    method: &str,
    path: &str,
    headers: &mut hyper::HeaderMap,
    body: reqwest::Body,
    caller: Caller<'_>,
) -> anyhow::Result<reqwest::Body> {
    let params = extract_assume_role_params(headers)?;

    let creds = resolve_credentials(
        &params.role_arn,
        &params.external_id,
        &params.region,
        caller,
    )
    .await?;

    let body_bytes = body::buffer_body(body).await?;
    let hostname = host.split(':').next().unwrap_or(host);
    let url = format!("https://{host}{path}");

    aws_sigv4::sign_request(method, &url, headers, &body_bytes, &creds, hostname)?;

    info!(
        method = %method,
        host = %host,
        path = %crate::log_redact::redact_for_log(path),
        role_arn = %params.role_arn,
        "AWS SigV4 signed (AssumeRole)"
    );

    Ok(reqwest::Body::from(body_bytes))
}

// ── Tests ───────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    const ARN: &str = "arn:aws:iam::123456789012:role/OneCLI-Agent-Role";

    fn headers(pairs: &[(&str, &str)]) -> hyper::HeaderMap {
        let mut h = hyper::HeaderMap::new();
        for (k, v) in pairs {
            h.insert(
                hyper::header::HeaderName::from_bytes(k.as_bytes()).expect("header name"),
                hyper::header::HeaderValue::from_str(v).expect("header value"),
            );
        }
        h
    }

    #[test]
    fn extracts_the_full_parameter_set() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-external-id", "onecli-abc-123"),
            ("x-onecli-aws-assume-region", "eu-west-2"),
        ]);

        let p = extract_assume_role_params(&mut h).expect("params");

        assert_eq!(p.role_arn, ARN);
        assert_eq!(p.external_id, "onecli-abc-123");
        assert_eq!(p.region, "eu-west-2");
        // Our internal headers must never reach the upstream.
        assert!(h.is_empty(), "internal headers should be stripped");
    }

    #[test]
    fn defaults_the_region_but_never_the_external_id() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-external-id", "onecli-abc-123"),
        ]);

        let p = extract_assume_role_params(&mut h).expect("params");

        assert_eq!(p.region, "us-east-1");
    }

    /// THE regression this guard exists for. The external ID is the
    /// confused-deputy defense: assuming the role without it is assuming it
    /// without the check the customer pinned in their trust policy. It used to
    /// default to "" and call AssumeRole anyway.
    #[test]
    fn refuses_when_the_external_id_header_is_absent() {
        let mut h = headers(&[("x-onecli-aws-role-arn", ARN)]);

        let err = extract_assume_role_params(&mut h).expect_err("must refuse");

        assert!(
            err.to_string().contains("x-onecli-aws-external-id"),
            "error should name the missing header, got: {err}"
        );
    }

    #[test]
    fn refuses_an_empty_external_id() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-external-id", ""),
        ]);

        let err = extract_assume_role_params(&mut h).expect_err("must refuse");

        assert!(
            err.to_string().contains("x-onecli-aws-external-id"),
            "error should name the header, got: {err}"
        );
    }

    /// Whitespace is not a value. AWS's own ExternalId pattern excludes
    /// spaces, so a blank header is the empty case wearing a disguise.
    #[test]
    fn refuses_a_whitespace_only_external_id() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-external-id", "   "),
        ]);

        let err = extract_assume_role_params(&mut h).expect_err("must refuse");

        assert!(
            err.to_string().contains("x-onecli-aws-external-id"),
            "error should name the header, got: {err}"
        );
    }

    #[test]
    fn refuses_when_the_role_arn_is_absent() {
        let mut h = headers(&[("x-onecli-aws-external-id", "onecli-abc-123")]);

        let err = extract_assume_role_params(&mut h).expect_err("must refuse");

        assert!(
            err.to_string().contains("x-onecli-aws-role-arn"),
            "error should name the missing header, got: {err}"
        );
    }

    /// A refused request must not be left half-stripped: the caller may log or
    /// otherwise inspect it, and a partially-mutated map is a trap.
    #[test]
    fn a_refusal_leaves_the_headers_untouched() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-assume-region", "eu-west-2"),
        ]);

        let _ = extract_assume_role_params(&mut h).expect_err("must refuse");

        assert!(
            h.contains_key("x-onecli-aws-role-arn"),
            "role arn must survive a refusal"
        );
        assert!(
            h.contains_key("x-onecli-aws-assume-region"),
            "region must survive a refusal"
        );
    }

    /// Unrelated headers belong to the caller's request and must pass through.
    #[test]
    fn leaves_non_onecli_headers_alone() {
        let mut h = headers(&[
            ("x-onecli-aws-role-arn", ARN),
            ("x-onecli-aws-external-id", "onecli-abc-123"),
            ("content-type", "application/json"),
        ]);

        extract_assume_role_params(&mut h).expect("params");

        assert_eq!(
            h.get("content-type").and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
    }

    fn key(external_id: &str, session: &str) -> CacheKey {
        CacheKey {
            role_arn: ARN.to_string(),
            external_id: external_id.to_string(),
            region: "us-east-1".to_string(),
            organization_id: "org-a".to_string(),
            workspace_id: "vault-a".to_string(),
            session_id: session.to_string(),
        }
    }

    fn cached(expires_at: i64) -> CachedCredentials {
        CachedCredentials {
            creds: AwsCredentials {
                access_key_id: "AKIA".to_string(),
                secret_access_key: "s".to_string(),
                session_token: None,
                region: "us-east-1".to_string(),
            },
            expires_at,
        }
    }

    /// The same role under another external id, another region or
    /// another session is another entry: a cached answer never serves a
    /// caller AWS has not checked with its own parameters.
    #[test]
    fn a_cached_answer_serves_only_the_same_parameters() {
        let cache = DashMap::new();
        remember(&cache, 8, key("ext-a", "s1"), cached(100), 0);
        assert!(cache.contains_key(&key("ext-a", "s1")));
        for other in [
            key("ext-b", "s1"),
            key("ext-a", "s2"),
            CacheKey {
                region: "eu-west-1".to_string(),
                ..key("ext-a", "s1")
            },
            // Equal parameters in another organization, or another vault.
            CacheKey {
                organization_id: "org-b".to_string(),
                ..key("ext-a", "s1")
            },
            CacheKey {
                workspace_id: "vault-b".to_string(),
                ..key("ext-a", "s1")
            },
        ] {
            assert!(!cache.contains_key(&other));
        }
    }

    /// A full cache drops what has expired, and never grows past its bound.
    #[test]
    fn the_cache_is_bounded() {
        let cache = DashMap::new();
        remember(&cache, 2, key("a", "s1"), cached(10), 0);
        remember(&cache, 2, key("a", "s2"), cached(100), 0);
        // Full of live entries: a third is not kept.
        remember(&cache, 2, key("a", "s3"), cached(100), 0);
        assert_eq!(cache.len(), 2);
        assert!(!cache.contains_key(&key("a", "s3")));
        // Once one has expired it makes room.
        remember(&cache, 2, key("a", "s3"), cached(100), 50);
        assert_eq!(cache.len(), 2);
        assert!(cache.contains_key(&key("a", "s3")));
        assert!(!cache.contains_key(&key("a", "s1")));
        // A key already present is refreshed even when full.
        remember(&cache, 2, key("a", "s3"), cached(200), 50);
        assert_eq!(cache.get(&key("a", "s3")).map(|e| e.expires_at), Some(200));
    }
}
