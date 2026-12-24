//! Certificate Authority management for MITM TLS interception.
//!
//! Handles generation, persistence, and caching of CA and leaf certificates.
//! The CA signs per-hostname leaf certs on the fly so the gateway can terminate
//! TLS with clients while forwarding to the real upstream server. Also home to
//! the one "verify nothing" upstream verifier every lane shares, and to the
//! rustls provider they all run on.

mod provider;
pub mod public;
pub mod rotation;

pub use provider::install_crypto_provider;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use base64::Engine;
use dashmap::DashMap;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
    KeyUsagePurpose, PKCS_ECDSA_P256_SHA256,
};
use rustls::client::danger::ServerCertVerifier;
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime};
use rustls::{CertificateError, RootCertStore, ServerConfig};
use time::OffsetDateTime;
use tokio::fs;
use tokio::io::AsyncWriteExt;
use tracing::info;

/// CA certificate validity: 10 years.
const CA_VALIDITY_DAYS: i64 = 3650;

/// Leaf certificate validity: 24 hours.
const LEAF_VALIDITY_HOURS: i64 = 24;

/// Re-generate leaf cert when less than 1 hour remains.
const LEAF_REFRESH_BUFFER: Duration = Duration::from_secs(3600);

/// The most leaves kept cached. A database client completes TLS before it
/// can present its token, so the name a leaf is signed for can come from an
/// unauthenticated peer: past this, expired entries are dropped and, if the
/// cache is still full, a new leaf is served without being cached.
const MAX_CACHED_LEAVES: usize = 4096;

/// Default CN for the self-hosted/OSS CA.
const LOCAL_CA_CN: &str = "OneCLI Local Gateway CA";

struct CachedCert {
    server_config: Arc<ServerConfig>,
    expires_at: SystemTime,
}

/// The application protocol a terminated TLS session carries, advertised to
/// the client through ALPN. A client that offers ALPN without the protocol
/// the gateway speaks on that lane is refused at the handshake (the
/// cross-protocol attack ALPN exists to stop).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AppProtocol {
    /// HTTP/1.1, the MITM lane. HTTP/2 is never offered.
    Http1,
    /// The PostgreSQL wire protocol, its IANA-registered ALPN id.
    Postgres,
}

impl AppProtocol {
    pub(crate) fn alpn_id(self) -> &'static [u8] {
        match self {
            Self::Http1 => b"http/1.1",
            Self::Postgres => b"postgresql",
        }
    }
}

pub struct CertificateAuthority {
    /// The CA certificate produced by rcgen. Used as the issuer in `signed_by()`
    /// when generating leaf certs. When loaded from disk, this is re-created
    /// with the same key+params so `signed_by` can reference it.
    ca_cert: rcgen::Certificate,
    /// CA private key.
    ca_key: KeyPair,
    /// The original CA certificate DER (from disk or initial generation).
    /// Included in leaf cert chains and served via the API for agents.
    ca_cert_der: CertificateDer<'static>,
    /// Cached leaf server configs per (protocol, hostname).
    leaf_cache: DashMap<(AppProtocol, String), CachedCert>,
}

impl CertificateAuthority {
    /// Load an existing CA from environment variables, disk, or generate a new one.
    ///
    /// Priority:
    /// 1. `GATEWAY_CA_KEY` + `GATEWAY_CA_CERT` env vars (injected by the deployment)
    /// 2. Files at `{data_dir}/gateway/ca.key` and `ca.pem` (OSS: persisted on disk)
    /// 3. Generate a new CA and persist to disk (OSS: first startup)
    pub async fn load_or_generate(data_dir: &Path) -> Result<Self> {
        // Check env vars first (a deployment that injects the CA as a secret)
        if let (Ok(key_pem), Ok(cert_pem)) = (
            std::env::var("GATEWAY_CA_KEY"),
            std::env::var("GATEWAY_CA_CERT"),
        ) {
            if !key_pem.is_empty() && !cert_pem.is_empty() {
                info!("loading CA from environment variables");
                return Self::from_pem(&key_pem, &cert_pem)
                    .context("loading the CA from GATEWAY_CA_KEY and GATEWAY_CA_CERT");
            }
        }

        // Fall back to disk (OSS mode)
        let gateway_dir = data_dir.join("gateway");
        let key_path = gateway_dir.join("ca.key");
        let cert_path = gateway_dir.join("ca.pem");

        if key_path.exists() && cert_path.exists() {
            info!(key = %key_path.display(), cert = %cert_path.display(), "loading existing CA");
            let pair = rotation::DiskStore::new(data_dir).running().await?;
            Self::from_pem(&pair.key, &pair.cert)
                .with_context(|| format!("loading the CA from {}", gateway_dir.display()))
        } else {
            info!(dir = %gateway_dir.display(), "generating new CA");
            fs::create_dir_all(&gateway_dir)
                .await
                .context("creating gateway data directory")?;
            Self::generate_and_persist(&key_path, &cert_path).await
        }
    }

    /// Get a rustls `ServerConfig` for a TLS handshake with a client connecting
    /// to `hostname`. Returns a cached config or generates a new leaf cert.
    pub fn server_config_for_host(&self, hostname: &str) -> Result<Arc<ServerConfig>> {
        self.server_config_for(hostname, AppProtocol::Http1)
    }

    /// [`Self::server_config_for_host`] for any [`AppProtocol`]: the same leaf
    /// certificate rules, advertising `protocol` through ALPN.
    pub fn server_config_for(
        &self,
        hostname: &str,
        protocol: AppProtocol,
    ) -> Result<Arc<ServerConfig>> {
        let key = (protocol, hostname.to_string());
        if let Some(entry) = self.leaf_cache.get(&key) {
            let refresh_at = entry
                .expires_at
                .checked_sub(LEAF_REFRESH_BUFFER)
                .unwrap_or(entry.expires_at);
            if SystemTime::now() < refresh_at {
                return Ok(Arc::clone(&entry.server_config));
            }
        }

        let config = Arc::new(self.generate_leaf(hostname, protocol)?);

        if self.leaf_cache.len() >= MAX_CACHED_LEAVES {
            let now = SystemTime::now();
            self.leaf_cache.retain(|_, entry| entry.expires_at > now);
            if self.leaf_cache.len() >= MAX_CACHED_LEAVES {
                return Ok(config);
            }
        }
        self.leaf_cache.insert(
            key,
            CachedCert {
                server_config: Arc::clone(&config),
                expires_at: SystemTime::now()
                    + Duration::from_secs(LEAF_VALIDITY_HOURS as u64 * 3600),
            },
        );

        Ok(config)
    }

    /// Return the CA certificate as PEM.
    /// Used by the web API (`GET /v1/gateway/ca`) for agents to download.
    #[allow(dead_code)]
    pub fn ca_cert_pem(&self) -> String {
        der_to_pem(self.ca_cert_der.as_ref())
    }

    /// The SHA-256 of the certificate sent after every leaf, in hex: which
    /// CA this gateway signs with.
    pub fn fingerprint(&self) -> String {
        hex::encode(ring::digest::digest(
            &ring::digest::SHA256,
            &self.ca_cert_der,
        ))
    }

    /// When the certificate sent after every leaf stops being valid.
    pub fn not_after(&self) -> Result<OffsetDateTime> {
        not_after(&self.ca_cert_der)
    }

    /// Load a CA from its key and its certificate list, both PEM.
    ///
    /// The first certificate is the one sent after every leaf, so it must
    /// hold the signing key: a list in the wrong order, or a key without its
    /// certificate, is an error here rather than a gateway every client
    /// refuses. The rest of the list is for the API, which hands it to agents
    /// (see [`rotation`]).
    ///
    /// rcgen signs with a `Certificate` as the issuer, and only makes one by
    /// signing it. So the issuer is made again from the same key and params:
    /// its name and key identifier are those of the CA the gateway minted.
    fn from_pem(key_pem: &str, cert_pem: &str) -> Result<Self> {
        let ca_key = KeyPair::from_pem(key_pem.trim()).context("parsing CA private key")?;
        let ca_cert_der = certificates(cert_pem)?
            .into_iter()
            .next()
            .context("no certificate found")?;
        let ca_cert = Self::build_ca_params()
            .self_signed(&ca_key)
            .context("re-creating CA certificate for signing")?;
        let ca = Self {
            ca_cert,
            ca_key,
            ca_cert_der,
            leaf_cache: DashMap::new(),
        };
        ca.ensure_signs_for(&ca.ca_cert_der)
            .context("the first certificate does not belong to the CA key")?;
        Ok(ca)
    }

    // ── Private ──────────────────────────────────────────────────────────

    /// Build CA `CertificateParams` with the standard DN and flags.
    fn build_ca_params() -> CertificateParams {
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params
            .distinguished_name
            .push(DnType::CommonName, LOCAL_CA_CN);
        params
            .distinguished_name
            .push(DnType::OrganizationName, "OneCLI");
        params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
        params.not_before = OffsetDateTime::now_utc();
        params.not_after = OffsetDateTime::now_utc() + time::Duration::days(CA_VALIDITY_DAYS);
        params
    }

    /// Mint a CA into the on-disk layout `load_or_generate` reads
    /// (`{data_dir}/gateway/ca.key` + `ca.pem`) WITHOUT starting anything,
    /// and refuse if either file already exists. This is
    /// `onecli-gateway --generate-ca`: deployments that keep the CA in a
    /// secret store (the Helm chart's Secret, Secrets Manager) mint it once
    /// with this and hand the two files back through
    /// `GATEWAY_CA_KEY`/`GATEWAY_CA_CERT`. Minted by THIS binary rather than
    /// by openssl on purpose: `from_pem` re-self-signs the CA with
    /// rcgen's own key-identifier method, so a CA whose SubjectKeyIdentifier
    /// was computed differently issues leaves whose AuthorityKeyIdentifier
    /// never matches, and every TLS client rejects the chain. Only a CA rcgen
    /// produced round-trips cleanly.
    pub async fn generate_into(data_dir: &Path) -> Result<(PathBuf, PathBuf)> {
        let gateway_dir = data_dir.join("gateway");
        let key_path = gateway_dir.join("ca.key");
        let cert_path = gateway_dir.join("ca.pem");
        for existing in [&key_path, &cert_path] {
            if existing.exists() {
                anyhow::bail!(
                    "refusing to overwrite existing CA material at {}",
                    existing.display()
                );
            }
        }
        fs::create_dir_all(&gateway_dir)
            .await
            .context("creating gateway data directory")?;
        Self::generate_and_persist(&key_path, &cert_path).await?;
        Ok((key_path, cert_path))
    }

    /// Generate a new CA, persist to disk, and return the authority.
    async fn generate_and_persist(key_path: &Path, cert_path: &Path) -> Result<Self> {
        let ca_key =
            KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generating CA key pair")?;
        let params = Self::build_ca_params();
        let ca_cert = params
            .self_signed(&ca_key)
            .context("self-signing CA certificate")?;

        let ca_cert_der = ca_cert.der().clone();

        write_file(key_path, &ca_key.serialize_pem(), 0o600).await?;
        write_file(cert_path, &der_to_pem(&ca_cert_der), 0o644).await?;

        info!(
            cn = LOCAL_CA_CN,
            key = %key_path.display(),
            cert = %cert_path.display(),
            "generated and persisted new CA"
        );

        Ok(Self {
            ca_cert,
            ca_key,
            ca_cert_der,
            leaf_cache: DashMap::new(),
        })
    }

    /// Check that a client which trusts only `certificate` accepts what this
    /// CA signs, with the verifier such a client would run.
    fn ensure_signs_for(&self, certificate: &CertificateDer<'_>) -> Result<()> {
        const NAME: &str = "gateway.invalid";
        let key =
            KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generating leaf key pair")?;
        let leaf = Self::leaf_params(NAME)?
            .signed_by(&key, &self.ca_cert, &self.ca_key)
            .context("signing leaf certificate")?;
        verify(leaf.der(), certificate, NAME, UnixTime::now())?;
        Ok(())
    }

    /// Build leaf certificate params for a hostname.
    fn leaf_params(hostname: &str) -> Result<CertificateParams> {
        let mut params = CertificateParams::new(vec![hostname.to_string()])
            .context("creating leaf cert params")?;
        params.distinguished_name.push(DnType::CommonName, hostname);
        params.use_authority_key_identifier_extension = true;
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        // Small backdate for clock skew
        params.not_before = OffsetDateTime::now_utc() - time::Duration::minutes(5);
        params.not_after = OffsetDateTime::now_utc() + time::Duration::hours(LEAF_VALIDITY_HOURS);
        Ok(params)
    }

    /// Generate a leaf certificate for `hostname`, signed by this CA, for a
    /// session carrying `protocol`. Returns a `ServerConfig` ready for use
    /// with `tokio-rustls`.
    fn generate_leaf(&self, hostname: &str, protocol: AppProtocol) -> Result<ServerConfig> {
        let leaf_key =
            KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generating leaf key pair")?;

        let params = Self::leaf_params(hostname)?;

        let leaf_cert = params
            .signed_by(&leaf_key, &self.ca_cert, &self.ca_key)
            .context("signing leaf certificate")?;

        // Build cert chain: leaf + original CA cert from disk
        let cert_chain = vec![leaf_cert.der().clone(), self.ca_cert_der.clone()];

        let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der()));

        let mut config = ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(cert_chain, key_der)
            .context("building leaf ServerConfig")?;

        // One protocol per lane: HTTP/2 is never negotiated on the MITM lane,
        // and a database client never lands on an HTTP config.
        config.alpn_protocols = vec![protocol.alpn_id().to_vec()];

        Ok(config)
    }

    /// Sign a leaf cert and return raw DER bytes. Used in tests to inspect extensions.
    #[cfg(test)]
    fn sign_leaf_der(&self, hostname: &str) -> Result<Vec<u8>> {
        let leaf_key =
            KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generating leaf key pair")?;
        let params = Self::leaf_params(hostname)?;
        let leaf_cert = params
            .signed_by(&leaf_key, &self.ca_cert, &self.ca_key)
            .context("signing leaf certificate")?;
        Ok(leaf_cert.der().to_vec())
    }
}

/// Accepts any server certificate, for upstreams whose certificate the gateway
/// is told not to check: hosts an operator explicitly exempted from
/// verification, and database connections stored with `sslmode=require`.
///
/// This is deliberately the same posture `reqwest`'s `danger_accept_invalid_certs`
/// gives the HTTP path: chain, hostname *and* handshake signature all go
/// unchecked. Parity is the point — an operator who exempts an internal host
/// expects it to work over every protocol, and the appliances that need the
/// exemption at all are exactly the ones with certificates and signature
/// algorithms nothing modern will accept.
#[derive(Debug)]
pub struct AcceptAnyServerCert;

impl rustls::client::danger::ServerCertVerifier for AcceptAnyServerCert {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &rustls::pki_types::ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    // Both signature paths must be stubbed: rustls calls exactly one depending
    // on the negotiated version, and TLS 1.2 is still reachable here.
    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &rustls::pki_types::CertificateDer<'_>,
        _dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        Ok(rustls::client::danger::HandshakeSignatureValid::assertion())
    }

    /// This list is load-bearing, not decoration: it becomes the ClientHello's
    /// `signature_algorithms`. Return nothing and the server finds no acceptable
    /// scheme and aborts *before sending a certificate* — the verifier above
    /// never runs, and skipping verification manifests as an unexplained
    /// handshake failure.
    ///
    /// Copied from reqwest so the two paths advertise the same thing. It
    /// deliberately includes schemes our own provider cannot verify (SHA-1,
    /// Ed448) — harmless, because nothing here verifies anything, and it is
    /// what lets a legacy appliance find something it can sign with.
    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        use rustls::SignatureScheme;
        vec![
            SignatureScheme::RSA_PKCS1_SHA1,
            SignatureScheme::ECDSA_SHA1_Legacy,
            SignatureScheme::RSA_PKCS1_SHA256,
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::RSA_PKCS1_SHA384,
            SignatureScheme::ECDSA_NISTP384_SHA384,
            SignatureScheme::RSA_PKCS1_SHA512,
            SignatureScheme::ECDSA_NISTP521_SHA512,
            SignatureScheme::RSA_PSS_SHA256,
            SignatureScheme::RSA_PSS_SHA384,
            SignatureScheme::RSA_PSS_SHA512,
            SignatureScheme::ED25519,
            SignatureScheme::ED448,
        ]
    }
}

/// Replace a file in one step, so a reader sees the old text or the new, and
/// a private one is never readable by others.
async fn write_file(path: &Path, text: &str, mode: u32) -> Result<()> {
    let mut new = path.as_os_str().to_owned();
    new.push(".new");
    let write = async {
        match fs::remove_file(&new).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(mode);
        #[cfg(not(unix))]
        let _ = mode;
        let mut file = options.open(&new).await?;
        file.write_all(text.as_bytes()).await?;
        file.sync_all().await?;
        fs::rename(&new, path).await
    };
    write
        .await
        .with_context(|| format!("writing {}", path.display()))
}

/// Every certificate of a PEM list, in order.
fn certificates(pem: &str) -> Result<Vec<CertificateDer<'static>>> {
    rustls_pemfile::certs(&mut pem.as_bytes())
        .collect::<std::io::Result<_>>()
        .context("parsing CA certificate PEM")
}

/// Verify `leaf` for `name` at `now`, trusting `root` alone.
fn verify(
    leaf: &CertificateDer<'_>,
    root: &CertificateDer<'_>,
    name: &'static str,
    now: UnixTime,
) -> Result<(), rustls::Error> {
    let mut roots = RootCertStore::empty();
    roots.add(root.clone().into_owned())?;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
        .build()
        .map_err(|e| rustls::Error::General(e.to_string()))?
        .verify_server_cert(
            leaf,
            &[],
            &ServerName::try_from(name).expect("a name"),
            &[],
            now,
        )
        .map(|_| ())
}

/// When a certificate stops being valid. Nothing in the tree reads a
/// certificate's dates directly, but the verifier names the end date when it
/// refuses an expired one, and at the end of time every certificate is.
fn not_after(certificate: &CertificateDer<'_>) -> Result<OffsetDateTime> {
    let end_of_time = UnixTime::since_unix_epoch(Duration::from_secs(u64::MAX));
    match verify(certificate, certificate, "gateway.invalid", end_of_time) {
        Err(rustls::Error::InvalidCertificate(CertificateError::ExpiredContext {
            not_after,
            ..
        })) => Ok(OffsetDateTime::from_unix_timestamp(
            not_after.as_secs().try_into()?,
        )?),
        other => anyhow::bail!("could not read the certificate's end date: {other:?}"),
    }
}

/// Encode raw DER bytes as a PEM-formatted certificate string.
fn der_to_pem(der: &[u8]) -> String {
    let b64 = base64::engine::general_purpose::STANDARD.encode(der);
    // Pre-allocate: header (28) + base64 lines with newlines + footer (26)
    let num_lines = b64.len().div_ceil(64);
    let capacity = 28 + b64.len() + num_lines + 26;
    let mut pem = String::with_capacity(capacity);
    pem.push_str("-----BEGIN CERTIFICATE-----\n");
    for chunk in b64.as_bytes().chunks(64) {
        pem.push_str(std::str::from_utf8(chunk).expect("base64 is valid utf8"));
        pem.push('\n');
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    pem
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Helper: generate a fresh CA for testing (no disk I/O).
    fn test_ca() -> CertificateAuthority {
        install_crypto_provider();
        let ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).expect("generate CA key pair");
        let params = CertificateAuthority::build_ca_params();
        let ca_cert = params.self_signed(&ca_key).expect("self-sign CA");
        let ca_cert_der = ca_cert.der().clone();
        CertificateAuthority {
            ca_cert,
            ca_key,
            ca_cert_der,
            leaf_cache: DashMap::new(),
        }
    }

    // ── CA generation tests ─────────────────────────────────────────────

    #[test]
    fn ca_generates_valid_self_signed_cert() {
        let ca = test_ca();
        // DER should be non-empty
        assert!(!ca.ca_cert_der.is_empty());
        // PEM should contain expected markers
        let pem = ca.ca_cert_pem();
        assert!(pem.starts_with("-----BEGIN CERTIFICATE-----"));
        assert!(pem.contains("-----END CERTIFICATE-----"));
    }

    #[test]
    fn ca_pem_contains_correct_cn() {
        let ca = test_ca();
        let pem = ca.ca_cert_pem();
        // Parse the PEM back to verify CN
        let mut reader = pem.as_bytes();
        let der = rustls_pemfile::certs(&mut reader)
            .next()
            .expect("has cert")
            .expect("valid PEM");
        // DER should match the original
        assert_eq!(der.as_ref(), ca.ca_cert_der.as_ref());
    }

    // ── Leaf cert tests ─────────────────────────────────────────────────

    #[test]
    fn leaf_cert_generates_valid_server_config() {
        let ca = test_ca();
        let config = ca
            .server_config_for_host("example.com")
            .expect("generate leaf");
        // ALPN should be HTTP/1.1 only
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }

    #[test]
    fn leaf_cert_different_hostnames_produce_distinct_configs() {
        let ca = test_ca();
        let config_a = ca.server_config_for_host("a.example.com").expect("leaf a");
        let config_b = ca.server_config_for_host("b.example.com").expect("leaf b");
        // They should be different Arc pointers (different certs)
        assert!(!Arc::ptr_eq(&config_a, &config_b));
    }

    /// A database lane advertises its own protocol, cached apart from the
    /// HTTP config for the same host: neither lane ever hands a client the
    /// other's ALPN.
    #[test]
    fn each_protocol_gets_its_own_alpn_and_cache_entry() {
        let ca = test_ca();
        let http = ca
            .server_config_for("db.example.com", AppProtocol::Http1)
            .expect("http leaf");
        let postgres = ca
            .server_config_for("db.example.com", AppProtocol::Postgres)
            .expect("postgres leaf");
        assert_eq!(http.alpn_protocols, vec![b"http/1.1".to_vec()]);
        assert_eq!(postgres.alpn_protocols, vec![b"postgresql".to_vec()]);
        assert!(!Arc::ptr_eq(&http, &postgres));
        let again = ca
            .server_config_for("db.example.com", AppProtocol::Postgres)
            .expect("cached postgres leaf");
        assert!(Arc::ptr_eq(&postgres, &again));
    }

    // ── Leaf cache tests ────────────────────────────────────────────────

    /// The scheme list is what the ClientHello advertises. An empty one makes
    /// the server abort before it ever sends a certificate, so "skip
    /// verification" would surface as an unexplained handshake failure.
    #[test]
    fn accept_any_server_cert_advertises_signature_schemes() {
        use rustls::client::danger::ServerCertVerifier;

        let schemes = AcceptAnyServerCert.supported_verify_schemes();
        assert!(schemes.contains(&rustls::SignatureScheme::RSA_PKCS1_SHA256));
    }

    #[test]
    fn leaf_cache_returns_same_config_within_validity() {
        let ca = test_ca();
        let config1 = ca
            .server_config_for_host("cached.example.com")
            .expect("first call");
        let config2 = ca
            .server_config_for_host("cached.example.com")
            .expect("second call");
        // Same Arc — served from cache
        assert!(Arc::ptr_eq(&config1, &config2));
    }

    #[test]
    fn leaf_cache_regenerates_when_expired() {
        let ca = test_ca();
        let config1 = ca
            .server_config_for_host("expire.example.com")
            .expect("first call");

        // Manually expire the cached entry
        if let Some(mut entry) = ca
            .leaf_cache
            .get_mut(&(AppProtocol::Http1, "expire.example.com".to_string()))
        {
            entry.expires_at = SystemTime::UNIX_EPOCH;
        }

        let config2 = ca
            .server_config_for_host("expire.example.com")
            .expect("second call after expiry");
        // Different Arc — cache was invalidated
        assert!(!Arc::ptr_eq(&config1, &config2));
    }

    /// Names a leaf is signed for can come from an unauthenticated peer, so
    /// the cache never grows past its bound: a full cache first sheds what
    /// has expired, and only serves uncached when everything is still live.
    #[test]
    fn leaf_cache_stays_bounded() {
        let ca = test_ca();
        let template = ca.server_config_for_host("seed.example.com").unwrap();
        let fill = |expires_at: SystemTime| {
            ca.leaf_cache.clear();
            for i in 0..MAX_CACHED_LEAVES {
                ca.leaf_cache.insert(
                    (AppProtocol::Postgres, format!("h{i}.example.com")),
                    CachedCert {
                        server_config: Arc::clone(&template),
                        expires_at,
                    },
                );
            }
        };

        fill(SystemTime::UNIX_EPOCH);
        let fresh = ca.server_config_for_host("new.example.com").unwrap();
        assert_eq!(ca.leaf_cache.len(), 1, "expired entries were shed");
        let again = ca.server_config_for_host("new.example.com").unwrap();
        assert!(Arc::ptr_eq(&fresh, &again), "and the new leaf was cached");

        fill(SystemTime::now() + Duration::from_secs(3600 * 24));
        let uncached = ca.server_config_for_host("other.example.com").unwrap();
        assert_eq!(ca.leaf_cache.len(), MAX_CACHED_LEAVES);
        let next = ca.server_config_for_host("other.example.com").unwrap();
        assert!(!Arc::ptr_eq(&uncached, &next), "served, never cached");
    }

    // ── der_to_pem round-trip ───────────────────────────────────────────

    /// The `--generate-ca` contract: a CA minted into a directory loads back
    /// through the ENV path (the Secret → `GATEWAY_CA_*` route the chart
    /// takes) and issues leaves a real TLS client verifies against the minted
    /// certificate. Checked with rustls's own webpki verifier, exactly what
    /// curl/node do at the proxy. An externally minted CA (openssl) passes the
    /// load and FAILS this verify, because `from_pem` re-self-signs with
    /// rcgen's key-identifier method, which is why the chart mints through
    /// the gateway binary.
    #[tokio::test]
    async fn generated_ca_round_trips_through_env_and_chains() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let (key_path, cert_path) = CertificateAuthority::generate_into(tmp.path())
            .await
            .expect("generate CA");
        assert_eq!(key_path, tmp.path().join("gateway").join("ca.key"));
        assert_eq!(cert_path, tmp.path().join("gateway").join("ca.pem"));

        let key_pem = std::fs::read_to_string(&key_path).expect("read key");
        let cert_pem = std::fs::read_to_string(&cert_path).expect("read cert");
        assert!(key_pem.starts_with("-----BEGIN PRIVATE KEY-----"));
        assert!(cert_pem.starts_with("-----BEGIN CERTIFICATE-----"));

        let ca = CertificateAuthority::from_pem(&key_pem, &cert_pem).expect("load pair");
        assert_eq!(ca.ca_cert_pem(), cert_pem);

        let leaf_der = ca.sign_leaf_der("chain.example.com").expect("sign leaf");

        // Verify the way a client would: trust ONLY the minted CA bytes.
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(ca.ca_cert_der.clone())
            .expect("minted CA is a valid trust anchor");
        let verifier = rustls::client::WebPkiServerVerifier::builder(Arc::new(roots))
            .build()
            .expect("verifier");
        use rustls::client::danger::ServerCertVerifier;
        let name = rustls::pki_types::ServerName::try_from("chain.example.com").expect("name");
        verifier
            .verify_server_cert(
                &CertificateDer::from(leaf_der),
                &[],
                &name,
                &[],
                rustls::pki_types::UnixTime::now(),
            )
            .expect("a leaf signed by the loaded CA chains to the minted certificate");
    }

    /// A list in the wrong order, or a key without its certificate, stops the
    /// boot: the gateway would sign what no client accepts.
    #[test]
    fn a_key_that_is_not_the_first_certificates_is_refused() {
        let (ours, other) = (test_ca(), test_ca());
        let key = ours.ca_key.serialize_pem();
        let (cert, other_cert) = (ours.ca_cert_pem(), other.ca_cert_pem());

        assert!(CertificateAuthority::from_pem(&key, &format!("{cert}{other_cert}")).is_ok());
        for wrong in [format!("{other_cert}{cert}"), other_cert] {
            let error = CertificateAuthority::from_pem(&key, &wrong)
                .err()
                .expect("a mismatch is refused");
            assert_eq!(
                error.to_string(),
                "the first certificate does not belong to the CA key"
            );
        }
        assert!(CertificateAuthority::from_pem(&key, "").is_err());
    }

    #[test]
    fn a_ca_ends_ten_years_after_it_was_minted() {
        let left = test_ca().not_after().expect("end date") - OffsetDateTime::now_utc();
        assert_eq!(left.whole_days(), CA_VALIDITY_DAYS - 1);
    }

    #[tokio::test]
    async fn generate_into_refuses_to_overwrite() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        CertificateAuthority::generate_into(tmp.path())
            .await
            .expect("first mint");
        let before = std::fs::read(tmp.path().join("gateway/ca.key")).expect("read");
        let err = CertificateAuthority::generate_into(tmp.path())
            .await
            .expect_err("second mint must refuse");
        assert!(err.to_string().contains("refusing to overwrite"), "{err}");
        let after = std::fs::read(tmp.path().join("gateway/ca.key")).expect("read");
        assert_eq!(before, after, "the existing key is untouched");
    }

    #[test]
    fn der_to_pem_round_trips() {
        let ca = test_ca();
        let original_der = ca.ca_cert_der.as_ref();
        let pem = der_to_pem(original_der);

        // Parse PEM back to DER
        let mut reader = pem.as_bytes();
        let decoded_der = rustls_pemfile::certs(&mut reader)
            .next()
            .expect("has cert")
            .expect("valid PEM");
        assert_eq!(decoded_der.as_ref(), original_der);
    }

    #[test]
    fn der_to_pem_has_64_char_lines() {
        let ca = test_ca();
        let pem = der_to_pem(ca.ca_cert_der.as_ref());
        for line in pem.lines() {
            if line.starts_with("-----") {
                continue;
            }
            assert!(line.len() <= 64, "line too long: {}", line.len());
        }
    }

    // ── Disk persistence tests ──────────────────────────────────────────

    #[tokio::test]
    async fn ca_persists_and_loads_from_disk() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let data_dir = tmp.path();

        // Generate and persist
        let ca1 = CertificateAuthority::load_or_generate(data_dir)
            .await
            .expect("generate CA");
        let pem1 = ca1.ca_cert_pem();

        // Load from disk
        let ca2 = CertificateAuthority::load_or_generate(data_dir)
            .await
            .expect("load CA");
        let pem2 = ca2.ca_cert_pem();

        // Same CA cert
        assert_eq!(pem1, pem2);
    }

    #[tokio::test]
    async fn ca_key_file_has_restricted_permissions() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let data_dir = tmp.path();

        CertificateAuthority::load_or_generate(data_dir)
            .await
            .expect("generate CA");

        let key_path = data_dir.join("gateway").join("ca.key");
        assert!(key_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = std::fs::metadata(&key_path)
                .expect("key metadata")
                .permissions();
            assert_eq!(perms.mode() & 0o777, 0o600);
        }
    }

    /// The MITM lane mints for `strip_port`'s output: a bare `::1` gets an
    /// IP SAN, the only form a client checks an IPv6 literal against.
    #[test]
    fn an_ipv6_leaf_carries_an_ip_san() {
        let params = CertificateAuthority::leaf_params("::1").expect("params");
        assert_eq!(
            params.subject_alt_names,
            vec![rcgen::SanType::IpAddress(std::net::IpAddr::V6(
                std::net::Ipv6Addr::LOCALHOST
            ))]
        );
        let dns = CertificateAuthority::leaf_params("example.com").expect("params");
        assert!(matches!(
            dns.subject_alt_names[..],
            [rcgen::SanType::DnsName(_)]
        ));
    }

    #[test]
    fn leaf_cert_contains_authority_key_identifier() {
        let ca = test_ca();

        // Uses the shared leaf_params() → same config as generate_leaf()
        let leaf_der = ca
            .sign_leaf_der("aki-test.example.com")
            .expect("sign leaf cert");

        // OID 2.5.29.35 (authorityKeyIdentifier) encoded as DER: 55 1d 23
        let aki_oid = [0x55, 0x1d, 0x23];
        assert!(
            leaf_der.windows(aki_oid.len()).any(|w| w == aki_oid),
            "leaf certificate must contain Authority Key Identifier extension (OID 2.5.29.35)"
        );
    }

    #[tokio::test]
    async fn leaf_signed_by_persisted_ca_is_valid() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let data_dir = tmp.path();

        // Generate, persist, reload
        let _ca1 = CertificateAuthority::load_or_generate(data_dir)
            .await
            .expect("generate CA");
        let ca2 = CertificateAuthority::load_or_generate(data_dir)
            .await
            .expect("load CA");

        // Generate leaf from reloaded CA — should not error
        let config = ca2
            .server_config_for_host("test.example.com")
            .expect("leaf from reloaded CA");
        assert_eq!(config.alpn_protocols, vec![b"http/1.1".to_vec()]);
    }
}
