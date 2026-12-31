//! The gateway's own public certificate: the pair an agent's TLS hop to the
//! proxy is served with, and the pair a database client gets when it names
//! the gateway's public host.
//!
//! Loaded from two files (`GATEWAY_TLS_CERT_FILE`, `GATEWAY_TLS_KEY_FILE`).
//! Set but unreadable at boot: the gateway does not start, it never falls
//! back to plain because a file was missing. The files are read again every
//! few seconds, and a changed pair replaces the old one with no restart, so
//! renewal drops no connection. A changed pair that does not load is logged
//! and the last good one is kept.
//!
//! Unlike the OneCLI CA's leaves, this pair is issued by a public CA, so
//! clients trust it by default.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::{CertifiedKey, SigningKey};
use rustls::{ServerConfig, SignatureScheme};
use time::OffsetDateTime;
use tracing::{error, info, warn};

use crate::AppProtocol;

/// The certificate chain file (PEM, leaf first).
pub const CERT_SETTING: &str = "GATEWAY_TLS_CERT_FILE";
/// The private key file (PEM: PKCS#8, PKCS#1 or SEC1).
pub const KEY_SETTING: &str = "GATEWAY_TLS_KEY_FILE";

/// How often the files are read again for a changed pair.
pub const RELOAD_INTERVAL: Duration = Duration::from_secs(5);

/// How often the days left on the certificate are logged.
const REPORT_INTERVAL: Duration = Duration::from_secs(24 * 3600);

/// Under this many days left, a renewal is late: ACME clients renew with a
/// third of the certificate's life left, which is 15 days of the 47 a public
/// certificate may last from 2029.
const RENEWAL_LATE_DAYS: i64 = 10;

/// Where the pair comes from, read from the two settings. `None` when
/// neither is set (no TLS hop: the port works as it always has).
pub fn paths_from(cert: Option<&str>, key: Option<&str>) -> Result<Option<(PathBuf, PathBuf)>> {
    let cert = cert.map(str::trim).filter(|v| !v.is_empty());
    let key = key.map(str::trim).filter(|v| !v.is_empty());
    match (cert, key) {
        (None, None) => Ok(None),
        (Some(cert), Some(key)) => Ok(Some((PathBuf::from(cert), PathBuf::from(key)))),
        (Some(_), None) => {
            bail!("{CERT_SETTING} is set but {KEY_SETTING} is not: set both or neither")
        }
        (None, Some(_)) => {
            bail!("{KEY_SETTING} is set but {CERT_SETTING} is not: set both or neither")
        }
    }
}

/// One signature scheme of each kind of key the gateway serves: RSA, ECDSA on
/// P-256 and P-384, and Ed25519.
const SERVED_KEY_KINDS: &[SignatureScheme] = &[
    SignatureScheme::RSA_PSS_SHA256,
    SignatureScheme::ECDSA_NISTP256_SHA256,
    SignatureScheme::ECDSA_NISTP384_SHA384,
    SignatureScheme::ED25519,
];

/// The key as a signer, when it is of a kind the gateway serves.
///
/// The provider also loads ECDSA P-521 and ML-DSA keys, which many TLS
/// clients cannot verify. A gateway on one would start, answer its health
/// check, and then fail those agents at the handshake, so the key is refused
/// here and the gateway does not start on it.
fn signing_key(der: &PrivateKeyDer<'_>) -> Result<Arc<dyn SigningKey>> {
    const REFUSED: &str = "the key file's key is of a kind the gateway does not take \
                           (it takes RSA, ECDSA on P-256 or P-384, and Ed25519)";
    let key = rustls::crypto::aws_lc_rs::sign::any_supported_type(der).context(REFUSED)?;
    if key.choose_scheme(SERVED_KEY_KINDS).is_none() {
        bail!(REFUSED);
    }
    Ok(key)
}

/// One loaded pair, and the raw bytes it came from (to tell a change).
struct Loaded {
    key: Arc<CertifiedKey>,
    source: (Vec<u8>, Vec<u8>),
}

/// Parse a chain and a key from PEM bytes, and check they belong together.
fn parse_pair(cert_pem: &[u8], key_pem: &[u8]) -> Result<Arc<CertifiedKey>> {
    let chain: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut &cert_pem[..])
        .collect::<Result<_, _>>()
        .context("reading the certificate file")?;
    if chain.is_empty() {
        bail!("the certificate file holds no certificate");
    }
    let key_der = rustls_pemfile::private_key(&mut &key_pem[..])
        .context("reading the key file")?
        .context("the key file holds no private key")?;
    let certified = CertifiedKey::new(chain, signing_key(&key_der)?);
    certified
        .keys_match()
        .context("the key does not belong to the certificate")?;
    Ok(Arc::new(certified))
}

/// The gateway's public pair, swapped in place when its files change.
pub struct PublicCert {
    cert_path: PathBuf,
    key_path: PathBuf,
    current: RwLock<Loaded>,
    /// The error of the bad state the files are in, if they are. A poll
    /// logs only when it changes: a file left broken for an hour is one
    /// line, not one every five seconds, so it does not hide other errors.
    bad_state: Mutex<Option<String>>,
    /// Error lines written by reloads, for the tests.
    errors_logged: AtomicU64,
}

impl std::fmt::Debug for PublicCert {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PublicCert")
            .field("cert_path", &self.cert_path)
            .field("key_path", &self.key_path)
            .finish_non_exhaustive()
    }
}

/// What a reload did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reload {
    /// The files are as they were.
    Unchanged,
    /// A new pair is served from now on.
    Replaced,
    /// The files changed but did not load: the last good pair stays.
    KeptLastGood,
}

impl PublicCert {
    /// Load the pair. An error here stops the boot.
    pub fn load(cert_path: &Path, key_path: &Path) -> Result<Self> {
        let source = read_both(cert_path, key_path)?;
        let key = parse_pair(&source.0, &source.1).with_context(|| {
            format!("loading {} and {}", cert_path.display(), key_path.display())
        })?;
        Ok(Self {
            cert_path: cert_path.to_path_buf(),
            key_path: key_path.to_path_buf(),
            current: RwLock::new(Loaded { key, source }),
            bad_state: Mutex::new(None),
            errors_logged: AtomicU64::new(0),
        })
    }

    /// Read the files again. A changed pair that loads replaces the one
    /// served. A changed pair that does not is logged, and the last good
    /// one stays.
    pub fn reload(&self) -> Reload {
        let source = match read_both(&self.cert_path, &self.key_path) {
            Ok(source) => source,
            Err(e) => {
                self.bad(
                    format!("{e:#}"),
                    "TLS certificate files unreadable; keeping the last good pair",
                );
                return Reload::KeptLastGood;
            }
        };
        if self.read_current(|loaded| loaded.source == source) {
            self.good();
            return Reload::Unchanged;
        }
        match parse_pair(&source.0, &source.1) {
            Ok(key) => {
                *self.current.write().unwrap_or_else(|p| p.into_inner()) = Loaded { key, source };
                self.good();
                info!("TLS certificate reloaded");
                self.report_days_left();
                Reload::Replaced
            }
            Err(e) => {
                self.bad(
                    format!("{e:#}"),
                    "TLS certificate files changed but do not load; keeping the last good pair",
                );
                Reload::KeptLastGood
            }
        }
    }

    /// Log a bad state once: again only when its error changes.
    fn bad(&self, error: String, message: &str) {
        let mut state = self.bad_state.lock().unwrap_or_else(|p| p.into_inner());
        if state.as_deref() == Some(error.as_str()) {
            return;
        }
        error!(error = %error, "{message}");
        self.errors_logged.fetch_add(1, Ordering::Relaxed);
        *state = Some(error);
    }

    /// Leave a bad state, saying so once.
    fn good(&self) {
        let mut state = self.bad_state.lock().unwrap_or_else(|p| p.into_inner());
        if state.take().is_some() {
            info!("TLS certificate files readable again");
        }
    }

    fn read_current<T>(&self, f: impl FnOnce(&Loaded) -> T) -> T {
        f(&self.current.read().unwrap_or_else(|p| p.into_inner()))
    }

    /// The pair served right now.
    pub fn current(&self) -> Arc<CertifiedKey> {
        self.read_current(|loaded| Arc::clone(&loaded.key))
    }

    /// Whether the certificate served right now is valid for `name`: the
    /// test for "the client named the gateway's own public host".
    pub fn covers(&self, name: &str) -> bool {
        let key = self.current();
        let Some(leaf) = key.cert.first() else {
            return false;
        };
        let Ok(server_name) = ServerName::try_from(name) else {
            return false;
        };
        let Ok(parsed) = rustls::server::ParsedCertificate::try_from(leaf) else {
            return false;
        };
        rustls::client::verify_server_name(&parsed, &server_name).is_ok()
    }

    /// A server config that always serves the current pair, offering
    /// `protocol` by ALPN. Built once: a reload changes what it serves.
    pub fn server_config(self: &Arc<Self>, protocol: AppProtocol) -> Arc<ServerConfig> {
        let mut config = ServerConfig::builder()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(Resolver(Arc::clone(self))));
        config.alpn_protocols = vec![protocol.alpn_id().to_vec()];
        Arc::new(config)
    }

    /// Whole days until the certificate served right now ends, negative once
    /// it has.
    fn days_left(&self) -> Result<i64> {
        let key = self.current();
        let leaf = key.cert.first().context("no certificate is served")?;
        Ok((crate::not_after(leaf)? - OffsetDateTime::now_utc()).whole_days())
    }

    /// Log how long the certificate lasts: a warning once a renewal is late.
    fn report_days_left(&self) {
        match self.days_left() {
            Ok(days_left) if days_left < RENEWAL_LATE_DAYS => {
                warn!(days_left, "the TLS certificate is about to end; renew it");
            }
            Ok(days_left) => info!(days_left, "TLS certificate"),
            Err(e) => warn!(error = %e, "could not read when the TLS certificate ends"),
        }
    }

    /// Read the files again every [`RELOAD_INTERVAL`], and report the days
    /// left every [`REPORT_INTERVAL`], for as long as the process runs.
    pub fn watch(self: &Arc<Self>) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(RELOAD_INTERVAL);
            let mut report = tokio::time::interval(REPORT_INTERVAL);
            tick.tick().await;
            loop {
                tokio::select! {
                    _ = report.tick() => this.report_days_left(),
                    _ = tick.tick() => {
                        let this = Arc::clone(&this);
                        // File reads off the async threads.
                        let _ = tokio::task::spawn_blocking(move || this.reload()).await;
                    }
                }
            }
        });
    }
}

fn read_both(cert_path: &Path, key_path: &Path) -> Result<(Vec<u8>, Vec<u8>)> {
    let cert =
        std::fs::read(cert_path).with_context(|| format!("reading {}", cert_path.display()))?;
    let key = std::fs::read(key_path).with_context(|| format!("reading {}", key_path.display()))?;
    Ok((cert, key))
}

#[derive(Debug)]
struct Resolver(Arc<PublicCert>);

impl ResolvesServerCert for Resolver {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.current())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::encoding::{AsDer, Pkcs8V1Der};
    use aws_lc_rs::rsa::{KeyPair as RsaKeyPair, KeySize};
    use aws_lc_rs::signature::{
        EcdsaKeyPair, EcdsaSigningAlgorithm, Ed25519KeyPair, PqdsaKeyPair,
        ECDSA_P256_SHA256_ASN1_SIGNING, ECDSA_P384_SHA384_ASN1_SIGNING,
        ECDSA_P521_SHA512_ASN1_SIGNING, ML_DSA_65_SIGNING,
    };
    use rcgen::{CertificateParams, KeyPair};

    /// PKCS#8 bytes as the key loader takes them.
    fn pkcs8(der: &[u8]) -> PrivateKeyDer<'static> {
        PrivateKeyDer::Pkcs8(der.to_vec().into())
    }

    fn ecdsa(alg: &'static EcdsaSigningAlgorithm) -> PrivateKeyDer<'static> {
        let key = EcdsaKeyPair::generate(alg).unwrap();
        pkcs8(key.to_pkcs8v1().unwrap().as_ref())
    }

    fn pem_pair(names: &[&str]) -> (String, String) {
        let key = KeyPair::generate().unwrap();
        let params =
            CertificateParams::new(names.iter().map(|n| (*n).to_string()).collect::<Vec<_>>())
                .unwrap();
        let cert = params.self_signed(&key).unwrap();
        (cert.pem(), key.serialize_pem())
    }

    fn write(dir: &Path, (cert, key): &(String, String)) -> (PathBuf, PathBuf) {
        let c = dir.join("cert.pem");
        let k = dir.join("key.pem");
        std::fs::write(&c, cert).unwrap();
        std::fs::write(&k, key).unwrap();
        (c, k)
    }

    fn serial(cert: &PublicCert) -> Vec<u8> {
        cert.current().cert[0].as_ref().to_vec()
    }

    #[test]
    fn counts_the_days_left_on_the_pair_it_serves() {
        let ending_in = |days: i64| {
            let key = KeyPair::generate().unwrap();
            let mut params = CertificateParams::new(vec!["gw.test".to_string()]).unwrap();
            // Half a day more, so the count does not turn over mid-test.
            params.not_after = OffsetDateTime::now_utc() + time::Duration::hours(days * 24 + 12);
            (params.self_signed(&key).unwrap().pem(), key.serialize_pem())
        };
        let dir = tempfile::tempdir().unwrap();
        let (c, k) = write(dir.path(), &ending_in(47));
        let cert = PublicCert::load(&c, &k).unwrap();
        assert_eq!(cert.days_left().unwrap(), 47);

        write(dir.path(), &ending_in(3));
        assert_eq!(cert.reload(), Reload::Replaced);
        assert_eq!(cert.days_left().unwrap(), 3);
    }

    #[test]
    fn neither_setting_is_no_pair_and_one_alone_is_an_error() {
        assert!(paths_from(None, None).unwrap().is_none());
        assert!(paths_from(Some(" "), Some("")).unwrap().is_none());
        assert!(paths_from(Some("/c"), Some("/k")).unwrap().is_some());
        assert!(paths_from(Some("/c"), None).is_err());
        assert!(paths_from(None, Some("/k")).is_err());
    }

    #[test]
    fn loads_a_pair_and_knows_its_names() {
        let dir = tempfile::tempdir().unwrap();
        let (c, k) = write(dir.path(), &pem_pair(&["gateway.example.test"]));
        let cert = PublicCert::load(&c, &k).unwrap();
        assert!(cert.covers("gateway.example.test"));
        assert!(cert.covers("GATEWAY.example.test"));
        assert!(!cert.covers("postgres.gateway.onecli"));
        assert!(!cert.covers("other.example.test"));
        assert!(!cert.covers(""));
    }

    #[test]
    fn refuses_to_load_a_missing_file_a_mismatch_or_no_certificate() {
        let dir = tempfile::tempdir().unwrap();
        let (c, k) = write(dir.path(), &pem_pair(&["a.example.test"]));
        assert!(PublicCert::load(&dir.path().join("nope.pem"), &k).is_err());
        assert!(PublicCert::load(&c, &dir.path().join("nope.pem")).is_err());

        let other = pem_pair(&["a.example.test"]);
        let k2 = dir.path().join("other-key.pem");
        std::fs::write(&k2, &other.1).unwrap();
        let err = PublicCert::load(&c, &k2).unwrap_err();
        assert!(format!("{err:#}").contains("does not belong"), "{err:#}");

        let empty = dir.path().join("empty.pem");
        std::fs::write(&empty, "").unwrap();
        assert!(PublicCert::load(&empty, &k).is_err());
    }

    #[test]
    fn serves_rsa_p256_p384_and_ed25519_keys_and_no_other_kind_the_provider_loads() {
        let rsa = RsaKeyPair::generate(KeySize::Rsa2048).unwrap();
        let rsa: Pkcs8V1Der<'_> = rsa.as_der().unwrap();
        let ed25519 = Ed25519KeyPair::generate().unwrap();
        let served = [
            ("RSA", pkcs8(rsa.as_ref())),
            ("P-256", ecdsa(&ECDSA_P256_SHA256_ASN1_SIGNING)),
            ("P-384", ecdsa(&ECDSA_P384_SHA384_ASN1_SIGNING)),
            ("Ed25519", pkcs8(ed25519.to_pkcs8v1().unwrap().as_ref())),
        ];
        for (kind, key) in &served {
            assert!(signing_key(key).is_ok(), "{kind}");
        }

        let ml_dsa = PqdsaKeyPair::generate(&ML_DSA_65_SIGNING).unwrap();
        let refused = [
            ("P-521", ecdsa(&ECDSA_P521_SHA512_ASN1_SIGNING)),
            ("ML-DSA-65", pkcs8(ml_dsa.to_pkcs8v1().unwrap().as_ref())),
        ];
        for (kind, key) in &refused {
            // The provider loads it, so the refusal is the gateway's own.
            assert!(
                rustls::crypto::aws_lc_rs::sign::any_supported_type(key).is_ok(),
                "{kind}"
            );
            let err = signing_key(key).unwrap_err();
            assert!(
                format!("{err:#}").contains("does not take"),
                "{kind}: {err:#}"
            );
        }
    }

    #[test]
    fn a_changed_pair_replaces_the_old_and_a_broken_one_keeps_the_last_good() {
        let dir = tempfile::tempdir().unwrap();
        let (c, k) = write(dir.path(), &pem_pair(&["a.example.test"]));
        let cert = PublicCert::load(&c, &k).unwrap();
        let first = serial(&cert);
        assert_eq!(cert.reload(), Reload::Unchanged);

        write(dir.path(), &pem_pair(&["b.example.test"]));
        assert_eq!(cert.reload(), Reload::Replaced);
        let second = serial(&cert);
        assert_ne!(first, second);
        assert!(cert.covers("b.example.test"));

        // Half a renewal: a new certificate with the old key.
        std::fs::write(&c, pem_pair(&["c.example.test"]).0).unwrap();
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(serial(&cert), second);

        // Gone altogether.
        std::fs::remove_file(&k).unwrap();
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(serial(&cert), second);
        assert!(cert.covers("b.example.test"));
    }

    #[test]
    fn a_bad_state_is_logged_once_and_again_only_when_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let (c, k) = write(dir.path(), &pem_pair(&["a.example.test"]));
        let cert = PublicCert::load(&c, &k).unwrap();
        let logged = |cert: &PublicCert| cert.errors_logged.load(Ordering::Relaxed);

        std::fs::remove_file(&k).unwrap();
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(logged(&cert), 1, "two bad polls, one error");

        // A different bad state is a new line.
        std::fs::write(&k, "not a key").unwrap();
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(logged(&cert), 2);

        // Back to good, then the same bad state again: logged again.
        write(dir.path(), &pem_pair(&["b.example.test"]));
        assert_eq!(cert.reload(), Reload::Replaced);
        std::fs::write(&k, "not a key").unwrap();
        assert_eq!(cert.reload(), Reload::KeptLastGood);
        assert_eq!(logged(&cert), 3);
    }
}
