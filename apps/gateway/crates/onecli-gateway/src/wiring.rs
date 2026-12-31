//! Composition root: runtime backend selection.
//!
//! The one place shared infrastructure is wired to the backends a build
//! carries. The shared modules (`cache`, `approval`, `context::auth`,
//! `context::hooks`) define the traits and the defaults; a binary adds its
//! own through [`Hooks`], and `run` installs them once at startup.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use anyhow::Result;

use approval::ApprovalStore;
use ca::rotation::CaStore;
use cache::flush::FlushSignal;
use cache::CacheStore;
use context::auth::{RoleCheck, SessionValidator};
use context::hooks::{AppAccess, ExtraRoutes, Identity, RequestScope, SharedServices, UsageMeter};
use crypto::{CryptoService, EnvelopeCrypto, WriteFormat};

/// The setting that names the shared store several gateway instances use:
/// a URL the build's [`SharedStores`] understands. Unset or blank: the
/// in-memory stores.
pub const SHARED_STORE_SETTING: &str = "SHARED_STORE_URL";

/// Cache and approval stores several gateway instances can share, selected
/// when a shared store is configured ([`SHARED_STORE_SETTING`], or the
/// build's own settings).
#[async_trait::async_trait]
pub trait SharedStores: Send + Sync {
    /// The store's URL from this build's own settings, for a deployment that
    /// configures it by another name. `None`: only [`SHARED_STORE_SETTING`]
    /// selects it. An error refuses to start.
    fn url_from_own_settings(&self) -> Result<Option<String>> {
        Ok(None)
    }
    /// Startup check for a deployment that selects these stores at `url`.
    /// An error refuses to start. It must never repeat the URL, which can
    /// hold a password.
    fn check(&self, url: &str) -> Result<()> {
        let _ = url;
        Ok(())
    }
    async fn cache(&self, url: &str) -> Result<Arc<dyn CacheStore>>;
    async fn approvals(&self, url: &str) -> Result<Arc<dyn ApprovalStore>>;
    /// The flush signal between instances. Without one, a flush reaches only
    /// the instance that ran it.
    async fn flush_signal(&self, url: &str) -> Result<Arc<dyn FlushSignal>> {
        let _ = url;
        Ok(cache::flush::none())
    }
}

/// The backends a gateway build adds to the shared code, chosen by the binary
/// that calls [`crate::run`]. The default adds none: self-hosted session
/// cookies, no role rechecks, in-memory stores, no extra routes, and the
/// request-path defaults of `context::hooks`.
#[derive(Default)]
pub struct Hooks {
    envelope: Option<EnvelopeBackend>,
    ca_store: Option<CaStoreBackend>,
    shared_stores: Option<Box<dyn SharedStores>>,
    session_check: Option<Box<dyn SessionValidator>>,
    role_check: Option<Box<dyn RoleCheck>>,
    extra_routes: Option<ExtraRoutes>,
    request_scope: Option<Box<dyn RequestScope>>,
    identity: Option<Box<dyn Identity>>,
    app_access: Option<Box<dyn AppAccess>>,
    usage_meter: Option<Box<dyn UsageMeter>>,
    shared_services: Option<Box<dyn SharedServices>>,
    startup_check: Option<StartupCheck>,
    analytics: Option<telemetry::Analytics>,
    telemetry_observer: Option<Box<dyn telemetry::observer::Observer>>,
    default_workspace_fallback: Option<bool>,
    pinned_dashboard_origin: bool,
    keeps_model_calls: bool,
    build_label: Option<&'static str>,
}

/// Builds the store `--rotate-ca` works on. `None` for a deployment that keeps
/// its CA on the gateway's disk.
pub(crate) type CaStoreBackend = Box<
    dyn FnOnce() -> Pin<Box<dyn Future<Output = Result<Option<Box<dyn CaStore>>>> + Send>> + Send,
>;

/// A build's own check of the deployment, run once at startup. An error
/// refuses to start.
pub(crate) type StartupCheck = Box<dyn FnOnce(&Deployment<'_>) -> Result<()> + Send>;

/// What the gateway has resolved about its deployment by the time it runs
/// the build's startup check.
#[derive(Debug, Clone, Copy, Default)]
pub struct Deployment<'a> {
    /// The shared store's URL, when one is configured (see
    /// [`Hooks::shared_store_url`]). Never log it: it may carry a password.
    pub shared_store: Option<&'a str>,
}

impl Hooks {
    /// Give the build an envelope backend for stored secrets, used when
    /// `SECRET_ENCRYPTION_KEY` is not set. `build` runs once at startup, and
    /// only on such a deployment. Without one, a deployment without the key
    /// refuses to start.
    #[must_use]
    pub fn with_envelope<F, Fut, E>(mut self, build: F) -> Self
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<E>> + Send + 'static,
        E: EnvelopeCrypto + 'static,
    {
        self.envelope = Some(Box::new(move || {
            Box::pin(async move {
                let backend: Box<dyn EnvelopeCrypto> = Box::new(build().await?);
                Ok(backend)
            })
        }));
        self
    }

    /// Where the build keeps the gateway's CA, for `--rotate-ca`. `build` runs
    /// only in that mode, and answers `None` for a deployment that keeps it
    /// in the gateway's data dir, which is where every other build does.
    #[must_use]
    pub fn with_ca_store<F, Fut, S>(mut self, build: F) -> Self
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<Option<S>>> + Send + 'static,
        S: CaStore + 'static,
    {
        self.ca_store = Some(Box::new(move || {
            Box::pin(async move {
                Ok(build()
                    .await?
                    .map(|store| Box::new(store) as Box<dyn CaStore>))
            })
        }));
        self
    }

    pub(crate) async fn ca_store(&mut self) -> Result<Option<Box<dyn CaStore>>> {
        match self.ca_store.take() {
            Some(build) => build().await,
            None => Ok(None),
        }
    }

    /// Stores to use when a shared store is configured. Without them such a
    /// deployment refuses to start.
    #[must_use]
    pub fn with_shared_stores(mut self, stores: impl SharedStores + 'static) -> Self {
        self.shared_stores = Some(Box::new(stores));
        self
    }

    /// The session check for browser requests. Without one, the self-hosted
    /// session cookie is validated.
    #[must_use]
    pub fn with_session_check(mut self, check: impl SessionValidator + 'static) -> Self {
        self.session_check = Some(Box::new(check));
        self
    }

    /// The role recheck for API keys. Without one, every active member of
    /// the key's organization is trusted.
    #[must_use]
    pub fn with_role_check(mut self, check: impl RoleCheck + 'static) -> Self {
        self.role_check = Some(Box::new(check));
        self
    }

    /// Whether a role recheck was added (for a build's own wiring tests).
    #[must_use]
    pub fn has_role_check(&self) -> bool {
        self.role_check.is_some()
    }

    /// Routes mounted beside the control API's own. Without them, none.
    #[must_use]
    pub fn with_extra_routes(mut self, mount: ExtraRoutes) -> Self {
        self.extra_routes = Some(mount);
        self
    }

    /// The request scope (`context::hooks::RequestScope`). Without one,
    /// connections carry no scope and every scope check passes.
    #[must_use]
    pub fn with_request_scope(mut self, scope: impl RequestScope + 'static) -> Self {
        self.request_scope = Some(Box::new(scope));
        self
    }

    /// The identity resolver (`context::hooks::Identity`). Without one, only
    /// the users a workspace names directly are principals.
    #[must_use]
    pub fn with_identity(mut self, identity: impl Identity + 'static) -> Self {
        self.identity = Some(Box::new(identity));
        self
    }

    /// App access (`context::hooks::AppAccess`). Without it, every app is
    /// available.
    #[must_use]
    pub fn with_app_access(mut self, access: impl AppAccess + 'static) -> Self {
        self.app_access = Some(Box::new(access));
        self
    }

    /// A meter on credentialed calls (`context::hooks::UsageMeter`). Without
    /// one, every call is allowed and nothing is recorded.
    #[must_use]
    pub fn with_usage_meter(mut self, meter: impl UsageMeter + 'static) -> Self {
        self.usage_meter = Some(Box::new(meter));
        self
    }

    /// The organization services shared with a vault
    /// (`context::hooks::SharedServices`). Without one, none: a vault draws from
    /// its own rows only.
    #[must_use]
    pub fn with_shared_services(mut self, services: impl SharedServices + 'static) -> Self {
        self.shared_services = Some(Box::new(services));
        self
    }

    /// Where product analytics go. Without one, none are sent.
    #[must_use]
    pub fn with_analytics(mut self, analytics: Option<telemetry::Analytics>) -> Self {
        self.analytics = analytics;
        self
    }

    /// The analytics destination, taken once. Called by `run`.
    pub(crate) fn analytics(&mut self) -> Option<telemetry::Analytics> {
        self.analytics.take()
    }

    /// An observer of the request telemetry and of the approvals people
    /// decide (`telemetry::observer::Observer`). Without one, none is told.
    #[must_use]
    pub fn with_telemetry_observer(
        mut self,
        observer: impl telemetry::observer::Observer + 'static,
    ) -> Self {
        self.telemetry_observer = Some(Box::new(observer));
        self
    }

    /// Also log un-injected, allowed calls to model providers in the
    /// request log (token usage and spend). Without it, only injected or
    /// non-allowed requests are logged.
    #[must_use]
    pub fn with_model_call_logging(mut self, keep: bool) -> Self {
        self.keeps_model_calls = keep;
        self
    }

    /// Whether model calls are logged (see [`Self::with_model_call_logging`]).
    #[must_use]
    pub fn keeps_model_calls(&self) -> bool {
        self.keeps_model_calls
    }

    /// The label the boot line reports in its `edition` field, so a test or
    /// an operator can see which deployment kind started. Without one,
    /// `"Onprem"`: the public build is always a self-host.
    #[must_use]
    pub fn with_build_label(mut self, label: &'static str) -> Self {
        self.build_label = Some(label);
        self
    }

    /// The boot line's label (see [`Self::with_build_label`]).
    #[must_use]
    pub fn build_label(&self) -> &'static str {
        self.build_label.unwrap_or("Onprem")
    }

    /// A check of the deployment the build runs at startup, before the
    /// database connects and the listener starts. An error refuses to start.
    /// Without one, no extra check.
    #[must_use]
    pub fn with_startup_check(
        mut self,
        check: impl FnOnce(&Deployment<'_>) -> Result<()> + Send + 'static,
    ) -> Self {
        self.startup_check = Some(Box::new(check));
        self
    }

    /// Whether a startup check was added (for a build's own wiring tests).
    #[must_use]
    pub fn has_startup_check(&self) -> bool {
        self.startup_check.is_some()
    }

    /// Run the build's startup check, once. Called by `run`.
    pub(crate) fn run_startup_check(&mut self, deployment: &Deployment<'_>) -> Result<()> {
        match self.startup_check.take() {
            Some(check) => check(deployment),
            None => Ok(()),
        }
    }

    /// Whether this build carries an envelope backend.
    pub(crate) fn has_envelope(&self) -> bool {
        self.envelope.is_some()
    }

    /// Hand the envelope backend's builder over, leaving none behind.
    pub(crate) fn take_envelope(&mut self) -> Option<EnvelopeBackend> {
        self.envelope.take()
    }

    /// Whether a browser session without a workspace header falls back to
    /// the caller's default workspace. Without a choice it does: a
    /// self-hosted deployment has one organization to fall back to. A build
    /// that serves many organizations answers `false`, so the header is
    /// required.
    #[must_use]
    pub fn with_default_workspace_fallback(mut self, fallback: bool) -> Self {
        self.default_workspace_fallback = Some(fallback);
        self
    }

    /// The answer `run` installs (for a build's own wiring tests). Unset,
    /// it is `true`: the public build serves one organization. This differs
    /// on purpose from the shared code's own default when nothing is
    /// installed (`false`, the header is required), which fails closed if
    /// `run` is ever bypassed.
    #[must_use]
    pub fn default_workspace_fallback(&self) -> bool {
        self.default_workspace_fallback.unwrap_or(true)
    }

    /// Answer browser CORS for the dashboard origin alone, as the API does
    /// on a build that serves many organizations. Without it the gateway
    /// answers every origin the API trusts: the dashboard, its loopback
    /// twin, `ONECLI_TRUSTED_ORIGINS` and a split-host API
    /// (`context::origins`).
    #[must_use]
    pub fn with_pinned_dashboard_origin(mut self, pinned: bool) -> Self {
        self.pinned_dashboard_origin = pinned;
        self
    }

    /// The answer `run` installs (see [`Self::with_pinned_dashboard_origin`]).
    /// Unset, it is `false`: the public build is a self-host. The shared
    /// code's own default when nothing is installed is the pin, which fails
    /// closed if `run` is ever bypassed.
    #[must_use]
    pub fn pins_dashboard_origin(&self) -> bool {
        self.pinned_dashboard_origin
    }

    /// Install the session and role checks, and which browser origins the
    /// gateway's own routes answer. Called once by `run`.
    pub(crate) fn install_auth(&mut self) {
        context::auth::install_default_workspace_fallback(self.default_workspace_fallback());
        context::origins::install_pinned_dashboard_origin(self.pins_dashboard_origin());
        if let Some(check) = self.session_check.take() {
            context::auth::install_session_validator(check);
        }
        if let Some(check) = self.role_check.take() {
            context::auth::install_role_resolver(check);
        }
    }

    /// Install the request-path hooks. Called once by `run`, before the
    /// listener starts.
    pub(crate) fn install_request_hooks(&mut self) {
        if let Some(mount) = self.extra_routes.take() {
            context::hooks::install_extra_routes(mount);
        }
        if let Some(hook) = self.request_scope.take() {
            context::hooks::install_request_scope(hook);
        }
        if let Some(hook) = self.identity.take() {
            context::hooks::install_identity(hook);
        }
        if let Some(hook) = self.app_access.take() {
            context::hooks::install_app_access(hook);
        }
        if let Some(hook) = self.usage_meter.take() {
            context::hooks::install_usage_meter(hook);
        }
        if let Some(hook) = self.shared_services.take() {
            context::hooks::install_shared_services(hook);
        }
        if let Some(observer) = self.telemetry_observer.take() {
            telemetry::observer::install(observer);
        }
    }

    /// The shared store this deployment configures: [`SHARED_STORE_SETTING`]
    /// (`shared`, blank counts as unset) first, else the build's own
    /// settings. Other services may read those same settings for their own
    /// store, so naming both is not an error: the shared setting wins.
    pub(crate) fn shared_store_url(&self, shared: Option<&str>) -> Result<Option<String>> {
        let shared = shared.map(str::trim).filter(|v| !v.is_empty());
        if let Some(url) = shared {
            return Ok(Some(url.to_string()));
        }
        match &self.shared_stores {
            Some(stores) => stores.url_from_own_settings(),
            None => Ok(None),
        }
    }

    /// The startup check for a configured shared store (`url`, resolved by
    /// [`Self::shared_store_url`]): it needs the build's shared stores, and
    /// passes their own check.
    pub(crate) fn check_shared_stores(&self, url: Option<&str>) -> Result<()> {
        let Some(url) = url else {
            return Ok(());
        };
        match &self.shared_stores {
            Some(stores) => stores.check(url),
            None => anyhow::bail!(
                "{SHARED_STORE_SETTING} is set, but this gateway build keeps its cache \
                 and approvals in memory; unset {SHARED_STORE_SETTING} to run a single \
                 gateway on the in-memory stores."
            ),
        }
    }

    /// Create the cache and approval stores and the flush signal for this
    /// deployment: the shared ones at `url` when a shared store is
    /// configured, else the in-memory stores and no signal.
    pub(crate) async fn create_stores(&self, url: Option<&str>) -> Result<Stores> {
        let stores = self.select_stores(url).await?;
        // The usage meter counts in the gateway's own cache store. It was
        // installed before this runs (`install_request_hooks`), and it is
        // handed the store here, once, so no request has to lend it one.
        context::hooks::usage_meter().attach_store(stores.0.clone());
        Ok(stores)
    }

    async fn select_stores(&self, url: Option<&str>) -> Result<Stores> {
        let Some(url) = url else {
            return Ok((
                cache::in_memory(),
                approval::in_memory(),
                cache::flush::none(),
            ));
        };
        let stores = self.shared_stores.as_ref().ok_or_else(|| {
            anyhow::anyhow!(
                "{SHARED_STORE_SETTING} is set, but this gateway build has no shared stores"
            )
        })?;
        Ok((
            stores.cache(url).await?,
            stores.approvals(url).await?,
            stores.flush_signal(url).await?,
        ))
    }
}

/// The cache store, the approval store and the flush signal.
pub(crate) type Stores = (
    Arc<dyn CacheStore>,
    Arc<dyn ApprovalStore>,
    Arc<dyn FlushSignal>,
);

/// Builds an envelope backend. Async because a backend may read its
/// configuration (credentials, region) from the environment as it starts.
pub(crate) type EnvelopeBackend = Box<
    dyn FnOnce() -> Pin<Box<dyn Future<Output = Result<Box<dyn EnvelopeCrypto>>> + Send>> + Send,
>;

/// Why a gateway cannot read stored secrets: no `SECRET_ENCRYPTION_KEY`, and
/// no envelope backend in this build to use instead.
pub(crate) fn missing_secret_key() -> anyhow::Error {
    anyhow::anyhow!(
        "SECRET_ENCRYPTION_KEY is not set, and this gateway has no other way to \
         read stored secrets. Set it to the same value the API uses: the API \
         encrypts secrets with that key and the gateway decrypts them, so the \
         two must match."
    )
}

/// Create the crypto service.
///
/// `secret_encryption_key` (`SECRET_ENCRYPTION_KEY`) set → local
/// AES-256-GCM, and `envelope` is never built. Otherwise the build's envelope
/// backend, built here once. A build without one fails with
/// [`missing_secret_key`] (the startup check in `run` refuses the same
/// deployment earlier, before it connects to anything). Construction is
/// either/or, never both; decrypt still dispatches per ciphertext shape
/// inside `CryptoService`. The key comes in as a parameter so tests never
/// mutate process env. `write_format` is the parsed write format setting:
/// it picks the format of NEW values only, and reads accept every format.
///
/// `old_keys` is `SECRET_ENCRYPTION_KEYS_OLD`: local keys a stored value may
/// still name while the key is rotated. A bad setting refuses to start by
/// place, never by value, and so does the setting with no local key (an
/// envelope backend has its own key map and never reads it).
pub(crate) async fn create_crypto_service(
    secret_encryption_key: Option<&str>,
    old_keys: Option<&str>,
    envelope: Option<EnvelopeBackend>,
    write_format: WriteFormat,
) -> Result<CryptoService> {
    if let Some(key_b64) = secret_encryption_key {
        return Ok(
            CryptoService::from_base64_keys(key_b64, old_keys)?.with_write_format(write_format)
        );
    }
    if old_keys.is_some_and(|raw| !raw.trim().is_empty()) {
        return Err(crypto::BadOldKeys::NoCurrentKey.into());
    }
    let Some(build) = envelope else {
        return Err(missing_secret_key());
    };
    Ok(CryptoService::from_envelope_backend(build().await?).with_write_format(write_format))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// A 32-byte key, base64: what `SECRET_ENCRYPTION_KEY` holds. The bytes
    /// count up from 0 (the gateway e2e suite builds the same test key), and
    /// are encoded here so the file holds no key-shaped literal.
    fn key() -> String {
        let mut bytes = [0u8; 32];
        for (byte, value) in bytes.iter_mut().zip(0u8..) {
            *byte = value;
        }
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    /// An envelope backend that needs no network: it writes `fake:<plaintext>`
    /// split over the 4 parts the dispatch expects, and a real v2 envelope
    /// value under a fixed data key, so the owner and the key id are bound
    /// exactly as the real backend binds them.
    struct FakeEnvelope;

    /// The fake's data key and the bytes standing in for its wrapped form.
    const FAKE_DATA_KEY: [u8; 32] = [7; 32];
    const FAKE_WRAPPED_KEY: &[u8] = b"fake-wrapped-data-key";

    #[async_trait::async_trait]
    impl EnvelopeCrypto for FakeEnvelope {
        async fn decrypt(&self, parts: &[&str]) -> Result<crypto::Secret> {
            Ok(crypto::Secret::new(parts[3]))
        }
        async fn encrypt(&self, plaintext: &str) -> Result<String> {
            Ok(format!("edk:iv:tag:{plaintext}"))
        }
        async fn seal_v2(
            &self,
            plaintext: &str,
            owner: &crypto::CiphertextOwner<'_>,
        ) -> Result<String> {
            Ok(crypto::v2::seal_envelope(
                &FAKE_DATA_KEY,
                "k1",
                FAKE_WRAPPED_KEY,
                plaintext,
                owner,
            )?)
        }
        async fn open_v2(
            &self,
            key_id: &str,
            body: &[u8],
            owner: &crypto::CiphertextOwner<'_>,
        ) -> Result<crypto::Secret> {
            let parts = crypto::v2::split_envelope_body(body)?;
            assert_eq!(parts.encrypted_data_key, FAKE_WRAPPED_KEY);
            Ok(crypto::v2::open_sealed_with_bytes(
                &FAKE_DATA_KEY,
                key_id,
                parts.sealed,
                owner,
            )?)
        }
    }

    /// Both formats, so each wiring test runs under each setting.
    const FORMATS: [WriteFormat; 2] = [WriteFormat::V2, WriteFormat::V1];

    #[tokio::test]
    async fn the_key_selects_local_aes_and_never_builds_the_envelope_backend() {
        for format in FORMATS {
            let built = Arc::new(AtomicBool::new(false));
            let flag = built.clone();
            let mut hooks = Hooks::default().with_envelope(move || async move {
                flag.store(true, Ordering::SeqCst);
                Ok(FakeEnvelope)
            });

            let crypto = create_crypto_service(Some(&key()), None, hooks.take_envelope(), format)
                .await
                .expect("local AES");
            assert_eq!(crypto.write_format(), format);

            let sealed = crypto
                .encrypt("s3cret", &crypto::owners::TEST_OWNER)
                .await
                .expect("encrypt");
            match format {
                WriteFormat::V2 => {
                    assert!(
                        sealed.starts_with("v2.l"),
                        "the v2 local format: {format:?}"
                    );
                    assert!(!sealed.contains(':'));
                }
                WriteFormat::V1 => {
                    assert_eq!(sealed.split(':').count(), 3, "the old local format");
                    assert!(!sealed.starts_with("v2."));
                }
            }
            assert_eq!(
                crypto
                    .decrypt(&sealed, &crypto::owners::TEST_OWNER)
                    .await
                    .expect("decrypt"),
                "s3cret"
            );
            assert!(
                !built.load(Ordering::SeqCst),
                "a keyed deployment must not start the envelope backend"
            );
        }
    }

    #[tokio::test]
    async fn without_the_key_the_hooked_envelope_backend_serves() {
        for format in FORMATS {
            let mut hooks = Hooks::default().with_envelope(|| async { Ok(FakeEnvelope) });
            assert!(hooks.has_envelope());

            let crypto = create_crypto_service(None, None, hooks.take_envelope(), format)
                .await
                .expect("envelope backend");

            assert!(!hooks.has_envelope(), "the builder is handed over once");
            let sealed = crypto
                .encrypt("s3cret", &crypto::owners::TEST_OWNER)
                .await
                .expect("encrypt");
            match format {
                WriteFormat::V2 => assert!(sealed.starts_with("v2.k1."), "{format:?}"),
                WriteFormat::V1 => assert_eq!(sealed, "edk:iv:tag:s3cret"),
            }
            assert_eq!(
                crypto
                    .decrypt(&sealed, &crypto::owners::TEST_OWNER)
                    .await
                    .expect("decrypt"),
                "s3cret"
            );
        }
    }

    #[tokio::test]
    async fn a_value_of_either_format_opens_under_either_setting() {
        // Written under one setting, read by a service started with the
        // other: the setting never reaches a read.
        for writer_format in FORMATS {
            let writer = create_crypto_service(Some(&key()), None, None, writer_format)
                .await
                .expect("writer");
            let sealed = writer
                .encrypt("s3cret", &crypto::owners::TEST_OWNER)
                .await
                .expect("encrypt");
            for reader_format in FORMATS {
                let reader = create_crypto_service(Some(&key()), None, None, reader_format)
                    .await
                    .expect("reader");
                assert_eq!(
                    reader
                        .decrypt(&sealed, &crypto::owners::TEST_OWNER)
                        .await
                        .expect("decrypt"),
                    "s3cret",
                    "written {writer_format:?}, read {reader_format:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn the_old_keys_setting_is_read_and_a_bad_one_refuses_by_place() {
        let old = base64::engine::general_purpose::STANDARD.encode([2u8; 32]);
        // Listed: a value under the old key opens.
        let writer = create_crypto_service(Some(&old), None, None, WriteFormat::default())
            .await
            .expect("old key as current");
        let sealed = writer
            .encrypt("s3cret", &crypto::owners::TEST_OWNER)
            .await
            .expect("seal");
        let reader = create_crypto_service(Some(&key()), Some(&old), None, WriteFormat::default())
            .await
            .expect("with old keys");
        assert_eq!(
            reader
                .decrypt(&sealed, &crypto::owners::TEST_OWNER)
                .await
                .expect("open"),
            "s3cret"
        );

        // Bad: refused by place, and the message holds no key.
        let err = create_crypto_service(
            Some(&key()),
            Some(&format!("{old},{}", key())),
            None,
            WriteFormat::default(),
        )
        .await
        .err()
        .expect("same as current");
        let msg = err.to_string();
        assert!(msg.contains("the 2nd entry is the same as"), "{msg}");
        assert!(!msg.contains(&old) && !msg.contains(&key()), "{msg}");

        // Set with no local key: refused, even with an envelope backend.
        let mut hooks = Hooks::default().with_envelope(|| async { Ok(FakeEnvelope) });
        let err = create_crypto_service(
            None,
            Some(&old),
            hooks.take_envelope(),
            WriteFormat::default(),
        )
        .await
        .err()
        .expect("no current key");
        assert!(
            err.to_string()
                .starts_with("SECRET_ENCRYPTION_KEYS_OLD is set, but SECRET_ENCRYPTION_KEY is not"),
            "{err}"
        );
    }

    #[tokio::test]
    async fn without_the_key_or_a_backend_it_refuses_naming_the_variable() {
        let hooks = Hooks::default();
        assert!(!hooks.has_envelope());

        let err = create_crypto_service(None, None, None, WriteFormat::default())
            .await
            .err()
            .expect("no way to read secrets");
        assert!(
            err.to_string().contains("SECRET_ENCRYPTION_KEY is not set"),
            "{err}"
        );
    }

    #[test]
    fn no_telemetry_observer_by_default() {
        assert!(Hooks::default().telemetry_observer.is_none());
    }

    #[test]
    fn workspace_fallback_is_a_build_choice() {
        assert!(Hooks::default().default_workspace_fallback());
        assert!(!Hooks::default()
            .with_default_workspace_fallback(false)
            .default_workspace_fallback());
        assert!(Hooks::default()
            .with_default_workspace_fallback(true)
            .default_workspace_fallback());
    }

    #[test]
    fn the_dashboard_origin_pin_is_a_build_choice() {
        assert!(!Hooks::default().pins_dashboard_origin());
        assert!(Hooks::default()
            .with_pinned_dashboard_origin(true)
            .pins_dashboard_origin());
    }

    #[test]
    fn the_boot_label_is_a_build_choice() {
        assert_eq!(Hooks::default().build_label(), "Onprem");
        assert_eq!(
            Hooks::default().with_build_label("Cloud").build_label(),
            "Cloud"
        );
    }

    #[test]
    fn model_call_logging_is_a_build_choice() {
        assert!(!Hooks::default().keeps_model_calls());
        assert!(Hooks::default()
            .with_model_call_logging(true)
            .keeps_model_calls());
    }

    #[test]
    fn the_startup_check_runs_once_and_its_error_refuses() {
        assert!(
            Hooks::default()
                .run_startup_check(&Deployment::default())
                .is_ok(),
            "none: no check"
        );
        let mut hooks = Hooks::default().with_startup_check(|d| {
            assert_eq!(
                d.shared_store,
                Some("redis://s:1"),
                "the check sees the store"
            );
            anyhow::bail!("refused")
        });
        let deployment = Deployment {
            shared_store: Some("redis://s:1"),
        };
        assert_eq!(
            hooks
                .run_startup_check(&deployment)
                .expect_err("refuses")
                .to_string(),
            "refused"
        );
        assert!(!hooks.has_startup_check(), "taken once");
    }

    #[test]
    fn a_shared_store_without_shared_stores_refuses_with_a_neutral_reason() {
        let hooks = Hooks::default();
        assert_eq!(hooks.shared_store_url(None).unwrap(), None);
        assert_eq!(hooks.shared_store_url(Some("  ")).unwrap(), None);
        assert!(hooks.check_shared_stores(None).is_ok());
        let url = hooks
            .shared_store_url(Some(" redis://store.internal:6379 "))
            .unwrap();
        assert_eq!(url.as_deref(), Some("redis://store.internal:6379"));
        let err = hooks
            .check_shared_stores(url.as_deref())
            .expect_err("refuses");
        let msg = err.to_string();
        assert!(msg.contains("unset SHARED_STORE_URL"), "{msg}");
        assert!(!msg.contains("store.internal"), "{msg}");
        assert!(!msg.to_lowercase().contains("enterprise"), "{msg}");
    }

    /// Stores whose build names the store by its own settings.
    struct OwnSettings(Option<&'static str>);

    #[async_trait::async_trait]
    impl SharedStores for OwnSettings {
        fn url_from_own_settings(&self) -> Result<Option<String>> {
            Ok(self.0.map(str::to_string))
        }
        async fn cache(&self, _url: &str) -> Result<Arc<dyn CacheStore>> {
            Ok(cache::in_memory())
        }
        async fn approvals(&self, _url: &str) -> Result<Arc<dyn ApprovalStore>> {
            Ok(approval::in_memory())
        }
    }

    #[test]
    fn the_builds_own_settings_name_the_store_when_the_shared_setting_is_unset() {
        let own = Hooks::default().with_shared_stores(OwnSettings(Some("redis://own:1")));
        assert_eq!(
            own.shared_store_url(None).unwrap().as_deref(),
            Some("redis://own:1")
        );
        assert_eq!(
            own.shared_store_url(Some("")).unwrap().as_deref(),
            Some("redis://own:1")
        );
        assert_eq!(
            own.shared_store_url(Some("redis://shared:2"))
                .unwrap()
                .as_deref(),
            Some("redis://shared:2"),
            "the shared setting wins over the build's own"
        );

        let none = Hooks::default().with_shared_stores(OwnSettings(None));
        assert_eq!(none.shared_store_url(None).unwrap(), None);
        assert_eq!(
            none.shared_store_url(Some("redis://shared:2"))
                .unwrap()
                .as_deref(),
            Some("redis://shared:2")
        );
    }

    #[tokio::test]
    async fn a_failing_backend_build_fails_startup_with_its_reason() {
        let mut hooks = Hooks::default()
            .with_envelope(|| async { Err::<FakeEnvelope, _>(anyhow::anyhow!("no AWS region")) });

        let err = create_crypto_service(None, None, hooks.take_envelope(), WriteFormat::default())
            .await
            .err()
            .expect("the build error surfaces");
        assert!(err.to_string().contains("no AWS region"), "{err}");
    }

    /// A meter that keeps the store it is handed, for the test to read.
    struct KeepsItsStore(Arc<std::sync::Mutex<Vec<Arc<dyn CacheStore>>>>);

    impl UsageMeter for KeepsItsStore {
        fn attach_store(&self, store: Arc<dyn CacheStore>) {
            self.0.lock().expect("handed stores").push(store);
        }
    }

    /// Stores a build might add. With them the test below reads the same
    /// whichever stores this machine's environment selects.
    struct TestStores;

    #[async_trait::async_trait]
    impl SharedStores for TestStores {
        async fn cache(&self, _url: &str) -> Result<Arc<dyn CacheStore>> {
            Ok(cache::in_memory())
        }
        async fn approvals(&self, _url: &str) -> Result<Arc<dyn ApprovalStore>> {
            Ok(approval::in_memory())
        }
    }

    /// The build's usage meter is installed, and then handed the gateway's
    /// own cache store, once, when the stores are made: the very store the
    /// gateway goes on to use, not a second one.
    ///
    /// The one test in this binary that installs a request-path hook (a
    /// second installation panics).
    #[tokio::test]
    async fn the_installed_usage_meter_is_handed_the_gateways_cache_store() {
        let handed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut hooks = Hooks::default()
            .with_shared_stores(TestStores)
            .with_usage_meter(KeepsItsStore(Arc::clone(&handed)));
        hooks.install_request_hooks();
        assert!(
            handed.lock().expect("handed stores").is_empty(),
            "no store exists before the stores are made"
        );

        let (cache, _approvals, _flush) = hooks.create_stores(None).await.expect("stores");

        let handed = handed.lock().expect("handed stores");
        assert_eq!(handed.len(), 1, "handed exactly once");
        assert!(
            Arc::ptr_eq(&handed[0], &cache),
            "the meter was handed another store than the gateway's"
        );
    }
}
