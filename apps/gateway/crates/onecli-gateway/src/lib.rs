//! The gateway, as a library: the composition root every gateway binary runs.
//!
//! [`run`] parses the CLI, wires every runtime backend choice (`wiring`),
//! builds the shared context once, and runs the configured entrypoints
//! (`server::entrypoint`) until shutdown, then drives the drain.
//! Everything else lives in the workspace's library crates.
//!
//! A binary chooses its [`Hooks`]: the backends only some builds carry. The
//! `onecli-gateway` binary in this crate passes [`Hooks::default`], which adds
//! none. A build that carries more code passes its own.

mod wiring;

pub use wiring::{Deployment, Hooks, SharedStores, SHARED_STORE_SETTING};

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result};
use clap::Parser;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

use ca::rotation::{self, CaStore, DiskStore, Step};
use ca::CertificateAuthority;
use context::{PolicyEngine, RefreshGate};
use external_source::bitwarden::{BitwardenConfig, BitwardenSourceProvider};
use external_source::onepassword::OnePasswordSourceProvider;
use external_source::{ExternalSourceService, SourceProvider};
use server::{Entrypoint, GatewayServer};

#[derive(Parser)]
#[command(
    name = "onecli-gateway",
    about = "OneCLI MITM gateway for credential injection"
)]
struct Cli {
    /// Port to listen on.
    #[arg(long, default_value = "10255")]
    port: u16,

    /// Data directory for CA certificates and persistent state.
    #[arg(long, default_value = default_data_dir())]
    data_dir: PathBuf,

    /// Probe a running gateway's /healthz on --port and exit 0/1. Lets the
    /// image healthcheck run without curl/wget in the runtime image.
    #[arg(long)]
    healthcheck: bool,

    /// Mint the gateway CA into `<data-dir>/gateway/` (`ca.key` + `ca.pem`,
    /// the same files a first boot would create) and exit without starting
    /// the proxy. Refuses to overwrite an existing CA. For deployments that
    /// keep the CA in a secret store rather than on the gateway's disk (the
    /// Helm chart, Secrets Manager): mint once, store the two files, hand them
    /// back through `GATEWAY_CA_KEY` / `GATEWAY_CA_CERT`. Needs no database.
    #[arg(long)]
    generate_ca: bool,

    /// Take one step of a CA change and exit without starting the proxy:
    /// `publish`, then `switch`, then `drop-old`. Restart the gateway after
    /// each. Agents keep working at every step (see `ca::rotation`). Works on
    /// the CA in `<data-dir>/gateway/`, or where the build keeps its CA.
    /// Needs no database.
    #[arg(long, value_name = "STEP")]
    rotate_ca: Option<Step>,
}

/// Cap on the final telemetry flush, inside the overall shutdown budget.
const TELEMETRY_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);

/// Cap on closing the database pool: cosmetic cleanliness, never worth a hang.
const POOL_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

fn default_data_dir() -> &'static str {
    if cfg!(target_os = "linux") && Path::new("/app/data").exists() {
        "/app/data"
    } else {
        "~/.onecli"
    }
}

/// Run the gateway with the given [`Hooks`] until shutdown.
///
/// The whole process lifecycle: the rustls provider, the CLI, the one-shot
/// modes (`--healthcheck`, `--generate-ca`, `--rotate-ca`, which exit), the
/// startup checks, the wiring, the listener and the drain. A binary's `main`
/// is this call.
pub async fn run(mut hooks: Hooks) -> Result<()> {
    // First: every TLS config built below, and reqwest, read this provider.
    ca::install_crypto_provider();

    let cli = Cli::parse();

    // Healthcheck self-probe: before the tracing stack (silent output) and
    // after the rustls provider install above (reqwest needs it). Exits.
    if cli.healthcheck {
        run_healthcheck(cli.port).await;
    }

    // CA minting: before the tracing stack and before any config/DB work, so
    // it needs nothing but a writable --data-dir. Exits.
    if cli.generate_ca {
        run_generate_ca(&expand_tilde(&cli.data_dir)).await;
    }

    if let Some(step) = cli.rotate_ca {
        run_rotate_ca(hooks.ca_store().await, &expand_tilde(&cli.data_dir), step).await;
    }

    // Initialize logging: JSON for production (log aggregators), text for dev
    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    if std::env::var("LOG_FORMAT").as_deref() == Ok("json") {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(env_filter)
            .with_target(true)
            .flatten_event(true)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(env_filter).init();
    }

    // Before anything that can block: as PID 1 the kernel discards a SIGTERM
    // whose handler is still the default, so until this runs the process
    // cannot be stopped by anything short of SIGKILL. A signal arriving during
    // the startup below simply sets the flag, and the accept loop exits on its
    // first poll.
    shutdown::install();

    // This process holds decrypted credentials in memory. A core dump would
    // write them to disk, so turn core dumps off before any is loaded.
    if let Err(error) = no_core_dumps() {
        warn!(error = %error, "could not turn off core dumps");
    }

    let data_dir = expand_tilde(&cli.data_dir);

    // The e2e suite asserts the boot line's `edition` field ("Onprem" or
    // "Cloud"): keep the key and the values stable. The build names its
    // own label; the public build is always a self-host.
    info!(
        data_dir = %data_dir.display(),
        edition = hooks.build_label(),
        "starting onecli-gateway"
    );

    // The shared store several gateways use, if any: SHARED_STORE_URL, or
    // the build's own settings for it. SHARED_STORE_URL wins when both are set.
    let shared_store =
        hooks.shared_store_url(std::env::var(wiring::SHARED_STORE_SETTING).ok().as_deref())?;

    // Stored secrets need a key: SECRET_ENCRYPTION_KEY, or an envelope
    // backend this build carries. Without either, refuse now, before the
    // database connects, instead of failing on the first secret read.
    check_secret_key(
        std::env::var("SECRET_ENCRYPTION_KEY").ok().as_deref(),
        hooks.has_envelope(),
    )?;

    // Which format new stored values are written in. Read once, here, and a
    // bad value stops the gateway before it connects to anything: it never
    // falls back to a format nobody chose.
    let write_format =
        read_write_format(std::env::var(crypto::WRITE_FORMAT_SETTING).ok().as_deref())?;

    // A gateway with a shared store needs the build's shared stores, and
    // their own startup check; without them it refuses to start. Every
    // feature works on the in-memory stores.
    hooks.check_shared_stores(shared_store.as_deref())?;

    // The build's own check of the deployment. An error refuses to start.
    hooks.run_startup_check(&wiring::Deployment {
        shared_store: shared_store.as_deref(),
    })?;

    // The gateway puts absolute links into the responses agents relay to humans
    // ("open this URL to connect the app"). It answers proxy traffic, so unlike
    // the web app it has no incoming browser request to derive its own address
    // from. The configured external URL is the only thing that can tell it.
    // Say so once, loudly, rather than emitting links that look real and go
    // nowhere. Both warnings derive from the cached resolution, so they
    // describe the value actually in use.
    {
        use context::DashboardUrlSource;
        let resolved = context::resolved_dashboard();
        match resolved.source {
            DashboardUrlSource::Fallback => warn!(
                fallback = resolved.url.as_str(),
                "ONECLI_EXTERNAL_URL is not set: links in agent-facing \
                 responses will point at the fallback and will not open for \
                 anyone reaching OneCLI on a different address. Set \
                 ONECLI_EXTERNAL_URL (the legacy APP_URL alias also works) to \
                 the URL users browse to."
            ),
            DashboardUrlSource::Canonical => {
                if let Some(conflict) = resolved.alias_conflict.as_ref() {
                    warn!(
                        canonical = resolved.url.as_str(),
                        alias = conflict.value.as_str(),
                        alias_var = conflict.var,
                        "ONECLI_EXTERNAL_URL and its alias disagree; \
                         ONECLI_EXTERNAL_URL wins. Remove the alias line \
                         unless the difference is intentional."
                    );
                }
            }
            DashboardUrlSource::Alias => {}
        }
    }

    // The build's session and role checks, and its request-path hooks.
    hooks.install_auth();
    hooks.install_request_hooks();

    // The browser origins the gateway's own routes answer CORS for, read once
    // here so the log shows the set actually in use.
    {
        let origins = context::origins::resolved();
        info!(origins = ?origins.allowed, "browser origins answered on the gateway's own routes");
        for entry in &origins.ignored {
            warn!(
                entry = entry.as_str(),
                "ONECLI_TRUSTED_ORIGINS entry is not a valid scheme://host[:port] origin; ignoring it"
            );
        }
    }

    let ca = CertificateAuthority::load_or_generate(&data_dir).await?;
    info!(
        sha256 = %ca.fingerprint(),
        ends = %ca.not_after()?.date(),
        "CA certificate loaded"
    );

    // Support both DATABASE_URL and individual DB_* vars (injected separately by some deployments)
    let database_url = match std::env::var("DATABASE_URL") {
        Ok(url) => url,
        Err(_) => {
            let host =
                std::env::var("DB_HOST").context("DATABASE_URL or DB_HOST env var must be set")?;
            let port = std::env::var("DB_PORT").unwrap_or_else(|_| "5432".to_string());
            let user = std::env::var("DB_USERNAME").context("DB_USERNAME env var must be set")?;
            let pass = std::env::var("DB_PASSWORD").context("DB_PASSWORD env var must be set")?;
            let name = std::env::var("DB_NAME").unwrap_or_else(|_| "onecli".to_string());
            database_url_from_parts(&host, &port, &user, &pass, &name)
        }
    };
    let pool = db::create_pool(&database_url).await?;
    info!("database pool created");
    // No agent is ever dialed to the gateway's own database or shared store,
    // whatever GATEWAY_ALLOW_PRIVATE_DESTINATIONS opens (`proxy::egress`).
    proxy::egress::install_own_stores(&proxy::egress::own_stores_from(
        &database_url,
        shared_store.as_deref(),
    ))
    .await;
    let telemetry_pool = pool.clone();
    // The pool itself moves into the PolicyEngine below, and that moves into
    // the server, so the shutdown sequence needs its own handle to close it.
    let shutdown_pool = pool.clone();

    // Load crypto service for secret decryption/encryption.
    // SECRET_ENCRYPTION_KEY set → local AES-256-GCM; else the build's
    // envelope backend, if it carries one (see wiring::create_crypto_service).
    // Decrypt dispatches per ciphertext, so a mixed database keeps working.
    let crypto = Arc::new(
        wiring::create_crypto_service(
            std::env::var("SECRET_ENCRYPTION_KEY").ok().as_deref(),
            std::env::var(crypto::OLD_KEYS_SETTING).ok().as_deref(),
            hooks.take_envelope(),
            write_format,
        )
        .await?,
    );
    info!("crypto service initialized");

    // Outbound approval webhook: validated fail-fast at startup so a typo or
    // unreadable CA bundle never silently disables notifications.
    if let Some(webhook_config) =
        approval::webhook::WebhookConfig::from_env().map_err(anyhow::Error::msg)?
    {
        let webhook = approval::webhook::ApprovalWebhook::build(webhook_config)
            .await
            .map_err(anyhow::Error::msg)?;
        info!(
            target = webhook.target_origin(),
            signed = webhook.is_signed(),
            timeout_secs = webhook.timeout_secs(),
            "approval webhook configured"
        );
        approval::webhook::install(webhook);
    }

    // The build's shared stores when a shared store is configured, else
    // in-memory.
    let (cache, approval_store, flush_signal) =
        hooks.create_stores(shared_store.as_deref()).await?;
    // Received flush signals drop this process's opened rules.
    flush_signal.subscribe(proxy::connect::flush_signal::handler());
    info!("cache and approval stores created");

    // The vaults' sources, one provider each. Adding a provider is one line
    // here and its module in `external_source`.
    let proxy_url = std::env::var("BITWARDEN_PROXY_URL")
        .unwrap_or_else(|_| "wss://ap.lesspassword.dev".to_string());
    let providers: Vec<Arc<dyn SourceProvider>> = vec![
        Arc::new(OnePasswordSourceProvider::new(
            pool.clone(),
            Arc::clone(&crypto),
        )),
        Arc::new(
            BitwardenSourceProvider::new(
                BitwardenConfig { proxy_url },
                pool.clone(),
                Arc::clone(&crypto),
            )
            .with_store(Arc::clone(&cache)),
        ),
    ];
    // A value a destination refused is dropped on every process, through
    // the flush signal.
    let sources = Arc::new(
        ExternalSourceService::new(providers, pool.clone()).with_signal(Arc::clone(&flush_signal)),
    );
    flush_signal.subscribe(sources.flush_handler());

    // OAuth refreshes run on their own small, lazily-opened pool so one slow
    // provider can never park the shared pool's connections (see RefreshGate).
    let refresh_gate = Arc::new(RefreshGate::new(&pool));
    let shutdown_refresh_gate = Arc::clone(&refresh_gate);

    let policy_engine = Arc::new(PolicyEngine {
        pool,
        crypto: Arc::clone(&crypto),
        sources,
        refresh_gate,
        credentials: Arc::new(credential_hasher()),
    });
    // The door for the api stays shut on a secret that is too short. Say so
    // once, here, so the operator can see why.
    context::auth::warn_if_internal_secret_too_short();

    context::hooks::usage_meter().attach_pool(telemetry_pool.clone());
    telemetry::init(
        telemetry_pool,
        Arc::clone(&cache),
        hooks.analytics(),
        hooks.keeps_model_calls(),
    );
    info!("telemetry initialized");

    // No port here: it would report the *requested* value, which is `0` when the
    // OS is asked to choose. The listening line logs the address actually bound.
    info!("gateway ready");

    // Serve until a shutdown signal stops the listener.
    // SQL parsing for the database front door runs on its own threads, in
    // bounded memory; starting them can only fail on thread exhaustion.
    let parse_pool =
        dbproxy::parse_pool::ParsePool::new().context("starting the SQL parse threads")?;
    // The public pair for TLS on the shared port. Set but unreadable stops
    // the boot: the gateway never falls back to plain because a file is
    // missing.
    let public_cert = match ca::public::paths_from(
        std::env::var(ca::public::CERT_SETTING).ok().as_deref(),
        std::env::var(ca::public::KEY_SETTING).ok().as_deref(),
    )? {
        Some((cert, key)) => {
            let public = ca::public::PublicCert::load(&cert, &key)?;
            info!(cert = %cert.display(), "TLS on the gateway port with the public certificate");
            Some(Arc::new(public))
        }
        None => None,
    };
    // A bad value stops the boot: a typo must not quietly turn the header
    // read off behind a load balancer that sends one.
    let proxy_protocol = server::proxy_protocol::Mode::parse(
        std::env::var(server::proxy_protocol::SETTING)
            .ok()
            .as_deref(),
    )
    .map_err(anyhow::Error::msg)?;
    // The forwarded port: a bad value stops the boot.
    let forwarded_port = server::forwarded::port_from(
        std::env::var(server::forwarded::SETTING).ok().as_deref(),
        cli.port,
    )
    .map_err(anyhow::Error::msg)?;
    // The TLS-ended port: a bad value stops the boot.
    let tls_ended_port = server::tls_ended::port_from(
        std::env::var(server::tls_ended::SETTING).ok().as_deref(),
        cli.port,
        forwarded_port,
    )
    .map_err(anyhow::Error::msg)?;
    // The internal port: a bad value, or a port another listener has, stops
    // the boot.
    let mut taken = vec![(cli.port, "the gateway port")];
    if let Some(p) = forwarded_port {
        taken.push((p, server::forwarded::SETTING));
    }
    if let Some(p) = tls_ended_port {
        taken.push((p, server::tls_ended::SETTING));
    }
    let internal_port = server::internal_port::port_from(
        std::env::var(server::internal_port::SETTING)
            .ok()
            .as_deref(),
        &taken,
    )
    .map_err(anyhow::Error::msg)?;
    // The address form.
    server::address_form::install(server::address_form::Settings::from_value(
        std::env::var(server::address_form::HOST_SETTING)
            .ok()
            .as_deref(),
    ));
    let server = GatewayServer::new(
        ca,
        cli.port,
        policy_engine,
        server::Stores {
            cache,
            approvals: approval_store,
            flush_signal,
        },
        parse_pool,
    )
    .with_proxy_protocol(proxy_protocol);
    let server = match forwarded_port {
        Some(port) => server.with_forwarded_port(port),
        None => server,
    };
    let server = match tls_ended_port {
        Some(port) => server.with_tls_ended_port(port),
        None => server,
    };
    let server = match internal_port {
        Some(port) => server.with_internal_port(port),
        None => server,
    };
    let server = match public_cert {
        Some(public) => {
            public.watch();
            server.with_public_cert(public)
        }
        None => server,
    };
    let entrypoints: Vec<Box<dyn Entrypoint>> = vec![Box::new(server)];
    let result = server::entrypoint::run_all(entrypoints).await;

    // The drain, in the one order that does not lose data: connections first
    // (they are still emitting telemetry as they finish), then the telemetry
    // flush that persists what they emitted, then the database it wrote to.
    // Every phase draws from one budget, so the total cannot outrun the
    // orchestrator's patience however it is configured.
    let budget = shutdown::Budget::start();
    let drained = shutdown::drain_connections(budget.drain_share()).await;
    if !drained {
        warn!("drain deadline reached, remaining connections will be cut");
    }
    telemetry::core::shutdown(budget.allow(TELEMETRY_FLUSH_TIMEOUT)).await;
    context::hooks::usage_meter()
        .shutdown(budget.allow(TELEMETRY_FLUSH_TIMEOUT))
        .await;
    // Bounded: a detached approval-cleanup task can briefly hold a connection,
    // and no amount of tidiness is worth missing the SIGKILL deadline.
    let _ = tokio::time::timeout(budget.allow(POOL_CLOSE_TIMEOUT), async {
        tokio::join!(shutdown_pool.close(), shutdown_refresh_gate.close());
    })
    .await;

    info!(drained, "drain complete");
    result
}

/// Expand `~` at the start of a path to the user's home directory.
fn expand_tilde(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if s.starts_with("~/") || s == "~" {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(s.strip_prefix("~/").unwrap_or(""));
        }
    }
    path.to_path_buf()
}

/// Assemble a postgres URL from the individual DB_* parts (some deployments
/// inject them separately). Username and password are percent-encoded:
/// managed-database passwords can contain special characters that would
/// corrupt the URL. Env values come in as parameters so tests never mutate
/// process env.
fn database_url_from_parts(host: &str, port: &str, user: &str, pass: &str, name: &str) -> String {
    use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
    let user = utf8_percent_encode(user, NON_ALPHANUMERIC);
    let pass = utf8_percent_encode(pass, NON_ALPHANUMERIC);
    format!("postgresql://{user}:{pass}@{host}:{port}/{name}")
}

/// `onecli-gateway --generate-ca`: mint the CA into the data dir's on-disk
/// layout and exit. Prints the two paths on success (never the key) so a
/// wrapper can pick the files up; exits 1 with the reason on stderr otherwise.
/// The explicit exits matter: the release profile is panic=abort.
async fn run_generate_ca(data_dir: &Path) -> ! {
    match CertificateAuthority::generate_into(data_dir).await {
        Ok((key_path, cert_path)) => {
            println!("{}", key_path.display());
            println!("{}", cert_path.display());
            std::process::exit(0);
        }
        Err(error) => {
            eprintln!("generate-ca: {error:#}");
            std::process::exit(1);
        }
    }
}

/// `onecli-gateway --rotate-ca STEP`: take one step of a CA change and exit.
/// Says what was done, never the key.
async fn run_rotate_ca(store: Result<Option<Box<dyn CaStore>>>, data_dir: &Path, step: Step) -> ! {
    let done = async {
        let store: Box<dyn CaStore> = match store? {
            Some(store) => store,
            None => Box::new(DiskStore::lock(data_dir).await?),
        };
        rotation::rotate(store.as_ref(), step).await
    };
    match done.await {
        Ok(true) => println!("done"),
        Ok(false) => println!("already done"),
        Err(error) => {
            eprintln!("rotate-ca: {error:#}");
            std::process::exit(1);
        }
    }
    std::process::exit(0);
}

/// Self-probe for container healthchecks (`onecli-gateway --healthcheck`):
/// GET /healthz on 127.0.0.1:{port}, exit 0 on a 2xx, exit 1 otherwise. The
/// explicit exits matter: the release profile is panic=abort, so any
/// unwind-free failure path must still produce a clean 0/1 for any orchestrator.
async fn run_healthcheck(port: u16) -> ! {
    // With the header required, a probe without one is closed unanswered.
    // The probe is the gateway's own, from inside its container, so it says
    // so with a LOCAL header (no client address), as a load balancer's own
    // check does.
    let required = matches!(
        server::proxy_protocol::Mode::parse(
            std::env::var(server::proxy_protocol::SETTING)
                .ok()
                .as_deref()
        ),
        Ok(server::proxy_protocol::Mode::Required)
    );
    let healthy = if required {
        healthcheck_local_header_ok(port).await
    } else {
        healthcheck_ok(port).await
    };
    std::process::exit(if healthy { 0 } else { 1 });
}

async fn healthcheck_ok(port: u16) -> bool {
    // .no_proxy(): with a proxy env var set, reqwest would send the request
    // absolute-form through the proxy, and the gateway dispatches
    // absolute-form requests down its own proxy path, never to /healthz.
    // Failures go to stderr, which `docker inspect` (and any orchestrator) keeps
    // as the probe's output: an unhealthy verdict should say why.
    let client = match reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(3))
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            eprintln!("healthcheck: building the probe client failed: {error}");
            return false;
        }
    };
    match client
        .get(format!("http://127.0.0.1:{port}/healthz"))
        .send()
        .await
    {
        Ok(response) if response.status().is_success() => true,
        Ok(response) => {
            eprintln!("healthcheck: /healthz answered {}", response.status());
            false
        }
        Err(error) => {
            eprintln!("healthcheck: probing /healthz failed: {error}");
            false
        }
    }
}

/// The probe behind a LOCAL PROXY protocol header: one plain HTTP/1.1
/// request on a raw socket, since the HTTP client cannot write bytes before
/// its own. Healthy on a `2xx` status line.
async fn healthcheck_local_header_ok(port: u16) -> bool {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let probe = async {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
        let mut request = server::proxy_protocol::SIGNATURE.to_vec();
        request.extend_from_slice(&[0x20, 0x00, 0x00, 0x00]);
        request.extend_from_slice(
            b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        );
        stream.write_all(&request).await?;
        let mut head = [0u8; 12];
        stream.read_exact(&mut head).await?;
        std::io::Result::Ok(head)
    };
    match tokio::time::timeout(std::time::Duration::from_secs(3), probe).await {
        Ok(Ok(head)) if head.starts_with(b"HTTP/1.1 2") => true,
        Ok(Ok(head)) => {
            eprintln!(
                "healthcheck: /healthz answered {}",
                String::from_utf8_lossy(&head[9..])
            );
            false
        }
        Ok(Err(error)) => {
            eprintln!("healthcheck: probing /healthz failed: {error}");
            false
        }
        Err(_) => {
            eprintln!("healthcheck: probing /healthz timed out");
            false
        }
    }
}

/// The credential hasher, from `CREDENTIAL_PEPPER_SECRET`. A gateway with no
/// usable pepper still starts (a self-host restarted with an older compose
/// file must keep serving old tokens and sessions), refuses every hashed
/// credential, and says so once here. Never the value or its length.
fn credential_hasher() -> context::credentials::CredentialHasher {
    let hasher = context::credentials::CredentialHasher::from_env();
    if !hasher.can_hash() {
        warn!(
            "CREDENTIAL_PEPPER_SECRET is not set, or is shorter than 32 characters: \
             agent sessions and keys moved to hashed storage \
             are refused until it is set. Give the gateway the same value as the api."
        );
    }
    hasher
}

/// Refuse to start a gateway that cannot read stored secrets: no
/// `SECRET_ENCRYPTION_KEY` and no envelope backend in this build.
///
/// A set but blank or malformed key is not judged here: it selects local AES,
/// and `CryptoService::from_base64_key` rejects it with the exact reason.
/// Env values come in as parameters so tests never mutate process env.
fn check_secret_key(secret_encryption_key: Option<&str>, has_envelope: bool) -> Result<()> {
    if secret_encryption_key.is_none() && !has_envelope {
        return Err(wiring::missing_secret_key());
    }
    Ok(())
}

/// The format new stored values are written in, from the write format
/// setting. Unset or blank is the default (v2). Anything but `v2` or `v1`
/// refuses to start, naming the setting and never what was set. The value
/// comes in as a parameter so tests never mutate process env.
fn read_write_format(raw: Option<&str>) -> Result<crypto::WriteFormat> {
    Ok(crypto::WriteFormat::parse(raw)?)
}

/// Set the core-dump size limit to 0, soft and hard, so a crash never writes
/// the process memory (and the decrypted values in it) to disk. Lowering a
/// limit needs no privilege.
#[cfg(unix)]
fn no_core_dumps() -> std::io::Result<()> {
    let limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `setrlimit` reads one valid, initialized `rlimit` through the
    // pointer and keeps no reference to it after it returns.
    let rc = unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(unix))]
fn no_core_dumps() -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The limit really drops to 0. Run in a child process (this test binary
    /// again, with a marker variable), because the hard limit can never be
    /// raised again in the process that lowers it.
    #[cfg(unix)]
    #[test]
    fn no_core_dumps_sets_the_core_limit_to_zero() {
        const MARK: &str = "ONECLI_TEST_NO_CORE_DUMPS_CHILD";
        if std::env::var_os(MARK).is_some() {
            no_core_dumps().expect("setrlimit");
            // Linux shows the limit in /proc. Elsewhere the call's success
            // is what can be checked.
            if let Ok(limits) = std::fs::read_to_string("/proc/self/limits") {
                let line = limits
                    .lines()
                    .find(|l| l.starts_with("Max core file size"))
                    .expect("core line");
                let fields: Vec<&str> = line.split_whitespace().collect();
                assert_eq!(&fields[4..6], ["0", "0"], "{line}");
            }
            return;
        }
        let exe = std::env::current_exe().expect("test binary");
        let status = std::process::Command::new(exe)
            .args([
                "tests::no_core_dumps_sets_the_core_limit_to_zero",
                "--exact",
                "--test-threads=1",
            ])
            .env(MARK, "1")
            .status()
            .expect("run child");
        assert!(status.success(), "child failed: {status}");
    }

    #[test]
    fn secret_key_check_is_table_driven() {
        // (SECRET_ENCRYPTION_KEY, build has an envelope backend) -> starts?
        let cases: &[(Option<&str>, bool, bool)] = &[
            // The public build: the key is the only way to read secrets.
            (None, false, false),
            (Some("a2V5"), false, true),
            // Set but blank still selects local AES, which rejects it with
            // its own reason, so this check lets it through.
            (Some(""), false, true),
            // A build with an envelope backend starts keyless.
            (None, true, true),
            (Some("a2V5"), true, true),
        ];
        for (key, has_envelope, starts) in cases {
            let result = check_secret_key(*key, *has_envelope);
            assert_eq!(
                result.is_ok(),
                *starts,
                "({key:?}, {has_envelope}): {result:?}"
            );
            if let Err(err) = result {
                assert!(
                    err.to_string().contains("SECRET_ENCRYPTION_KEY is not set"),
                    "the refusal names the variable: {err}"
                );
            }
        }
    }

    #[test]
    fn write_format_setting_is_table_driven() {
        use crypto::WriteFormat;
        // SECRET_ENCRYPTION_FORMAT -> the format written, or a refusal.
        let cases: &[(Option<&str>, Option<WriteFormat>)] = &[
            (None, Some(WriteFormat::V2)),
            (Some(""), Some(WriteFormat::V2)),
            (Some("v2"), Some(WriteFormat::V2)),
            (Some("v1"), Some(WriteFormat::V1)),
            (Some("V1"), None),
            (Some("legacy"), None),
            (Some("v3"), None),
        ];
        for (raw, expected) in cases {
            let result = read_write_format(*raw);
            assert_eq!(result.as_ref().ok(), expected.as_ref(), "{raw:?}");
            if let Err(err) = result {
                let message = err.to_string();
                assert!(
                    message.contains("SECRET_ENCRYPTION_FORMAT must be"),
                    "{message}"
                );
                assert!(
                    !message.contains(raw.expect("a bad value is a set value")),
                    "the refusal never shows what was set: {message}"
                );
            }
        }
    }

    #[test]
    fn database_url_from_parts_is_table_driven() {
        // (host, port, user, pass, name) → expected URL. The special-character
        // rows are MUTATION-PROOF: drop the percent-encoding and they fail,
        // a managed-database password with `@:/?#[]%` would corrupt the URL.
        let cases: &[(&str, &str, &str, &str, &str, &str)] = &[
            (
                "db.internal",
                "5432",
                "onecli",
                "plain",
                "onecli",
                "postgresql://onecli:plain@db.internal:5432/onecli",
            ),
            (
                "db.internal",
                "6543",
                "user@corp",
                "p@ss:w/rd?#[]%",
                "onecli",
                "postgresql://user%40corp:p%40ss%3Aw%2Frd%3F%23%5B%5D%25@db.internal:6543/onecli",
            ),
            (
                "db.internal",
                "5432",
                "onecli",
                "pässwörd",
                "onecli",
                "postgresql://onecli:p%C3%A4ssw%C3%B6rd@db.internal:5432/onecli",
            ),
        ];

        for (host, port, user, pass, name, want) in cases {
            assert_eq!(
                database_url_from_parts(host, port, user, pass, name),
                *want,
                "parts ({host:?}, {port:?}, {user:?}, {pass:?}, {name:?})"
            );
        }
    }
}
