//! Changing the gateway's CA without breaking an agent that is running.
//!
//! An agent trusts the certificates it was given when it connected, and may
//! never ask again. So a change takes three steps, and at each one an agent
//! holding the old CA, the new one or both accepts the gateway:
//!
//! | step     | signs with | sends after the leaf | the API hands out |
//! | -------- | ---------- | -------------------- | ----------------- |
//! | publish  | old        | old                  | old, new          |
//! | switch   | new        | bridge               | new, old          |
//! | drop-old | new        | bridge               | new               |
//!
//! The bridge is the new CA's key certified by the old CA. An agent that
//! trusts only the old CA follows it, until the old CA itself ends or a later
//! change puts its own bridge there. The gateway sends the first certificate
//! of the list, and the API hands out every self-signed one, so one list says
//! both.
//!
//! The gateway mints the new CA itself, for the reason
//! [`CertificateAuthority::generate_into`] gives.

use std::fs::{File, TryLockError};
use std::path::{Path, PathBuf};
use std::str::FromStr;

use anyhow::{bail, Context, Result};
use async_trait::async_trait;
use rcgen::{KeyPair, PKCS_ECDSA_P256_SHA256};
use rustls::pki_types::CertificateDer;

use crate::{certificates, der_to_pem, not_after, CertificateAuthority};

/// One step of a CA change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Mint the new CA and hand it out beside the old one.
    Publish,
    /// Sign with the new CA.
    Switch,
    /// Stop handing out the old CA.
    DropOld,
}

impl FromStr for Step {
    type Err = String;

    fn from_str(name: &str) -> Result<Self, String> {
        match name {
            "publish" => Ok(Self::Publish),
            "switch" => Ok(Self::Switch),
            "drop-old" => Ok(Self::DropOld),
            _ => Err("expected publish, switch or drop-old".to_string()),
        }
    }
}

/// A CA key and its certificate list, both PEM. No `Debug`: it holds a key.
#[derive(Clone, PartialEq, Eq)]
pub struct CaPair {
    pub key: String,
    pub cert: String,
}

/// What a deployment keeps of its CA.
#[derive(Clone, PartialEq, Eq)]
pub struct CaMaterial {
    /// What the gateway runs on: `GATEWAY_CA_KEY` and `GATEWAY_CA_CERT`.
    pub current: CaPair,
    /// Between publish and switch, what the gateway runs on after switch.
    pub next: Option<CaPair>,
}

/// Where a deployment keeps its CA.
#[async_trait]
pub trait CaStore: Send + Sync {
    async fn load(&self) -> Result<CaMaterial>;
    async fn save(&self, material: &CaMaterial) -> Result<()>;
}

/// Take one step on the CA in `store`. Returns false when the step was taken
/// before, so a run that failed halfway can be started again.
pub async fn rotate(store: &dyn CaStore, step: Step) -> Result<bool> {
    let Some(material) = advance(&store.load().await?, step)? else {
        return Ok(false);
    };
    store.save(&material).await?;
    Ok(true)
}

/// The CA after `step`, or `None` when it is already there.
///
/// Where a change stands is read from the list, which only this module
/// writes: `next` is set from publish to switch, and the old CA is the third
/// certificate from switch to drop-old.
fn advance(now: &CaMaterial, step: Step) -> Result<Option<CaMaterial>> {
    let list = certificates(&now.current.cert)?;
    if list.is_empty() {
        bail!("the CA has no certificate");
    }
    match (step, &now.next, list.as_slice()) {
        (Step::Publish, None, [_] | [_, _]) => publish(&now.current, list).map(Some),
        (Step::Publish, Some(next), _) => finish_publish(&now.current, next, list),
        (Step::Publish, None, _) => bail!("the last change is not finished: run drop-old first"),

        (Step::Switch, Some(next), _) => {
            CertificateAuthority::from_pem(&next.key, &next.cert).context("the published CA")?;
            Ok(Some(CaMaterial {
                current: next.clone(),
                next: None,
            }))
        }
        (Step::Switch, None, [_, _, _]) => Ok(None),
        (Step::Switch, None, _) => bail!("no new CA is published: run publish first"),

        (Step::DropOld, Some(_), _) => {
            bail!("the gateway still signs with the old CA: run switch first")
        }
        (Step::DropOld, None, [bridge, new, _old]) => {
            let current = CaPair {
                key: now.current.key.clone(),
                cert: to_pem([bridge, new]),
            };
            CertificateAuthority::from_pem(&current.key, &current.cert)?;
            Ok(Some(CaMaterial {
                current,
                next: None,
            }))
        }
        (Step::DropOld, None, [_, _]) => Ok(None),
        (Step::DropOld, None, _) => bail!("no CA change has started: run publish first"),
    }
}

/// Mint the next CA and add it to the list handed out.
fn publish(current: &CaPair, mut list: Vec<CertificateDer<'static>>) -> Result<CaMaterial> {
    let old = CertificateAuthority::from_pem(&current.key, &current.cert)?;
    // The list is one CA, or the bridge and CA an earlier change left.
    let old_root = list.last().context("no certificate found")?;
    old.ensure_signs_for(old_root)
        .context("the last certificate does not belong to the CA key")?;

    let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).context("generating CA key pair")?;
    let root = CertificateAuthority::build_ca_params()
        .self_signed(&key)
        .context("self-signing CA certificate")?;
    let mut bridge = CertificateAuthority::build_ca_params();
    // Every CA of a gateway has the same name, so a client tells the old one
    // from the new by key identifier. Useless once the old CA has ended.
    bridge.use_authority_key_identifier_extension = true;
    bridge.not_after = not_after(old_root)?;
    let bridge = bridge
        .signed_by(&key, &old.ca_cert, &old.ca_key)
        .context("signing the bridge certificate")?;

    let next = CaPair {
        key: key.serialize_pem(),
        cert: to_pem([bridge.der(), root.der(), old_root]),
    };
    list.push(root.der().clone());
    Ok(CaMaterial {
        current: CaPair {
            key: current.key.clone(),
            cert: to_pem(&list),
        },
        next: Some(next),
    })
}

/// Publish again. The next CA is saved before the list that hands it out, so
/// a run that stopped between the two left it off the list.
fn finish_publish(
    current: &CaPair,
    next: &CaPair,
    mut list: Vec<CertificateDer<'static>>,
) -> Result<Option<CaMaterial>> {
    let root = certificates(&next.cert)?
        .into_iter()
        .nth(1)
        .context("the published CA has no certificate of its own")?;
    if list.contains(&root) {
        return Ok(None);
    }
    list.push(root);
    Ok(Some(CaMaterial {
        current: CaPair {
            key: current.key.clone(),
            cert: to_pem(&list),
        },
        next: Some(next.clone()),
    }))
}

fn to_pem<'a>(list: impl IntoIterator<Item = &'a CertificateDer<'static>>) -> String {
    list.into_iter().map(|cert| der_to_pem(cert)).collect()
}

/// A CA kept as files in the gateway's data dir: `ca.key` and `ca.pem`, the
/// files `load_or_generate` reads, and `ca-next.key` and `ca-next.pem`.
pub struct DiskStore {
    dir: PathBuf,
    /// Held while the files are being changed, and let go with this value.
    _lock: Option<File>,
}

impl DiskStore {
    /// The files, to read them.
    pub(crate) fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join("gateway"),
            _lock: None,
        }
    }

    /// The files, to change them. One run at a time: two would leave the key
    /// of one beside the certificates of the other. The lock is on the folder
    /// because every file in it is replaced by a new one.
    pub async fn lock(data_dir: &Path) -> Result<Self> {
        let Self { dir, .. } = Self::new(data_dir);
        let folder = tokio::fs::File::open(&dir)
            .await
            .with_context(|| format!("opening {}", dir.display()))?
            .into_std()
            .await;
        match folder.try_lock() {
            Ok(()) => Ok(Self {
                dir,
                _lock: Some(folder),
            }),
            Err(TryLockError::WouldBlock) => {
                bail!("another run is changing {}", dir.display())
            }
            Err(TryLockError::Error(e)) => {
                Err(e).with_context(|| format!("locking {}", dir.display()))
            }
        }
    }

    /// The pair the gateway runs on. A switch replaces the key and then the
    /// list, so one that stopped in between left the next CA's key beside the
    /// old list. The whole pair is then the next one, until switch is run
    /// again and puts it in place.
    pub(crate) async fn running(&self) -> Result<CaPair> {
        let CaMaterial { current, next } = self.load().await?;
        Ok(next
            .filter(|next| next.key == current.key)
            .unwrap_or(current))
    }

    async fn read(&self, name: &str) -> Result<CaPair> {
        let read = |extension: &str| {
            let path = self.dir.join(format!("{name}.{extension}"));
            async move {
                tokio::fs::read_to_string(&path)
                    .await
                    .with_context(|| format!("reading {}", path.display()))
            }
        };
        Ok(CaPair {
            key: read("key").await?,
            cert: read("pem").await?,
        })
    }

    async fn write(&self, name: &str, pair: &CaPair) -> Result<()> {
        crate::write_file(&self.dir.join(format!("{name}.key")), &pair.key, 0o600).await?;
        crate::write_file(&self.dir.join(format!("{name}.pem")), &pair.cert, 0o644).await
    }
}

#[async_trait]
impl CaStore for DiskStore {
    async fn load(&self) -> Result<CaMaterial> {
        // The certificate is written last and removed first: with it, the
        // pair is whole.
        let whole = self.dir.join("ca-next.pem");
        let next = if tokio::fs::try_exists(&whole)
            .await
            .with_context(|| format!("looking for {}", whole.display()))?
        {
            Some(self.read("ca-next").await?)
        } else {
            None
        };
        Ok(CaMaterial {
            current: self.read("ca").await?,
            next,
        })
    }

    async fn save(&self, material: &CaMaterial) -> Result<()> {
        if let Some(next) = &material.next {
            self.write("ca-next", next).await?;
        }
        self.write("ca", &material.current).await?;
        if material.next.is_none() {
            for name in ["ca-next.pem", "ca-next.key"] {
                let path = self.dir.join(name);
                match tokio::fs::remove_file(&path).await {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                        return Err(e).with_context(|| format!("removing {}", path.display()))
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use rustls::client::danger::ServerCertVerifier;
    use rustls::client::WebPkiServerVerifier;
    use rustls::pki_types::{ServerName, UnixTime};
    use rustls::RootCertStore;

    use super::*;

    const HOST: &str = "api.example.com";

    fn fresh() -> CaMaterial {
        crate::install_crypto_provider();
        let key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let cert = CertificateAuthority::build_ca_params()
            .self_signed(&key)
            .unwrap();
        CaMaterial {
            current: CaPair {
                key: key.serialize_pem(),
                cert: to_pem([cert.der()]),
            },
            next: None,
        }
    }

    fn step(now: &CaMaterial, step: Step) -> CaMaterial {
        advance(now, step)
            .unwrap()
            .expect("the step changes something")
    }

    fn refusal(now: &CaMaterial, step: Step) -> String {
        advance(now, step).err().expect("refused").to_string()
    }

    /// The certificate of the CA itself: the last of a list between changes.
    fn root(material: &CaMaterial) -> CertificateDer<'static> {
        certificates(&material.current.cert).unwrap().pop().unwrap()
    }

    /// Whether a client that trusts `roots` accepts a gateway running on
    /// `material`: the leaf, and the one certificate sent after it.
    fn accepts(roots: &[&CertificateDer<'static>], material: &CaMaterial) -> bool {
        let gateway =
            CertificateAuthority::from_pem(&material.current.key, &material.current.cert).unwrap();
        let mut store = RootCertStore::empty();
        for root in roots {
            store.add((*root).clone()).unwrap();
        }
        WebPkiServerVerifier::builder(Arc::new(store))
            .build()
            .unwrap()
            .verify_server_cert(
                &CertificateDer::from(gateway.sign_leaf_der(HOST).unwrap()),
                std::slice::from_ref(&gateway.ca_cert_der),
                &ServerName::try_from(HOST).unwrap(),
                &[],
                UnixTime::now(),
            )
            .is_ok()
    }

    #[test]
    fn every_agent_accepts_the_gateway_at_every_step() {
        let before = fresh();
        let published = step(&before, Step::Publish);
        let switched = step(&published, Step::Switch);
        let dropped = step(&switched, Step::DropOld);
        let (old, new) = (root(&before), root(&dropped));

        for (name, now) in [
            ("published", &published),
            ("switched", &switched),
            ("dropped", &dropped),
        ] {
            assert!(accepts(&[&old], now), "holds the old CA only, {name}");
            assert!(accepts(&[&old, &new], now), "holds both, {name}");
        }
        // Handed out only once the gateway signs with the new CA.
        assert!(accepts(&[&new], &dropped));
        assert!(accepts(&[&new], &switched));

        let stranger = root(&fresh());
        assert!(!accepts(&[&stranger], &switched));
        assert!(!accepts(&[&old], &fresh()));
    }

    #[test]
    fn the_new_ca_signs_only_after_the_switch() {
        let before = fresh();
        let published = step(&before, Step::Publish);
        assert!(published.current.key == before.current.key);

        let switched = step(&published, Step::Switch);
        assert!(switched.current.key != before.current.key);
        assert!(switched.next.is_none());
        // The old key is gone once nothing signs with it.
        assert!(!switched.current.cert.contains("PRIVATE KEY"));
        assert_eq!(
            certificates(&switched.current.cert).unwrap()[2],
            root(&before)
        );
    }

    #[test]
    fn a_second_change_follows_the_first() {
        let first = [Step::Publish, Step::Switch, Step::DropOld]
            .into_iter()
            .fold(fresh(), |now, next| step(&now, next));
        let held = root(&first);
        let second = [Step::Publish, Step::Switch, Step::DropOld]
            .into_iter()
            .fold(first, |now, next| step(&now, next));

        assert!(root(&second) != held);
        assert!(accepts(&[&held], &second));
        assert!(accepts(&[&root(&second)], &second));
    }

    #[test]
    fn a_step_taken_twice_changes_nothing() {
        let mut now = fresh();
        for next in [Step::Publish, Step::Switch, Step::DropOld] {
            now = step(&now, next);
            if next != Step::DropOld {
                assert!(advance(&now, next).unwrap().is_none(), "{next:?}");
            }
        }
        assert!(advance(&now, Step::DropOld).unwrap().is_none());
    }

    #[test]
    fn a_step_out_of_order_is_refused() {
        let before = fresh();
        assert!(refusal(&before, Step::Switch).contains("run publish first"));
        assert!(refusal(&before, Step::DropOld).contains("run publish first"));

        let published = step(&before, Step::Publish);
        assert!(refusal(&published, Step::DropOld).contains("run switch first"));

        let switched = step(&published, Step::Switch);
        assert!(refusal(&switched, Step::Publish).contains("run drop-old first"));
    }

    #[test]
    fn a_ca_without_a_certificate_is_refused_as_that() {
        let mut empty = fresh();
        empty.current.cert.clear();
        for step in [Step::Publish, Step::Switch, Step::DropOld] {
            assert_eq!(refusal(&empty, step), "the CA has no certificate");
        }
    }

    #[test]
    fn a_list_this_module_did_not_write_is_refused() {
        let mut by_hand = fresh();
        by_hand.current.cert.push_str(&fresh().current.cert);
        assert!(refusal(&by_hand, Step::Publish).contains("last certificate"));
    }

    #[test]
    fn the_bridge_ends_with_the_ca_that_signed_it() {
        let before = fresh();
        let next = step(&before, Step::Publish).next.unwrap();
        let bridge = certificates(&next.cert).unwrap().remove(0);
        assert_eq!(
            not_after(&bridge).unwrap(),
            not_after(&root(&before)).unwrap()
        );
    }

    /// A run that stopped after it saved the next CA, before the list.
    #[test]
    fn an_interrupted_publish_is_finished_with_the_same_ca() {
        let before = fresh();
        let whole = step(&before, Step::Publish);
        let interrupted = CaMaterial {
            current: before.current,
            next: whole.next.clone(),
        };
        assert!(step(&interrupted, Step::Publish) == whole);
    }

    #[tokio::test]
    async fn a_change_on_disk_ends_with_a_ca_the_gateway_loads() {
        crate::install_crypto_provider();
        let tmp = tempfile::tempdir().unwrap();
        CertificateAuthority::generate_into(tmp.path())
            .await
            .unwrap();
        let store = DiskStore::new(tmp.path());
        let old = root(&store.load().await.unwrap());

        for next in [Step::Publish, Step::Switch, Step::DropOld] {
            assert!(rotate(&store, next).await.unwrap(), "{next:?}");
            assert!(accepts(&[&old], &store.load().await.unwrap()), "{next:?}");
        }

        let mut files: Vec<_> = std::fs::read_dir(tmp.path().join("gateway"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        files.sort();
        assert_eq!(files, ["ca.key", "ca.pem"]);
    }

    #[tokio::test]
    async fn a_switch_that_stopped_between_its_files_still_starts() {
        crate::install_crypto_provider();
        let tmp = tempfile::tempdir().unwrap();
        CertificateAuthority::generate_into(tmp.path())
            .await
            .unwrap();
        let store = DiskStore::new(tmp.path());
        let old = root(&store.load().await.unwrap());
        rotate(&store, Step::Publish).await.unwrap();
        let next = store.load().await.unwrap().next.unwrap();
        crate::write_file(&tmp.path().join("gateway/ca.key"), &next.key, 0o600)
            .await
            .unwrap();

        let gateway = CertificateAuthority::load_or_generate(tmp.path())
            .await
            .unwrap();
        assert!(gateway.ca_key.serialize_pem() == next.key);
        let running = CaMaterial {
            current: store.running().await.unwrap(),
            next: None,
        };
        assert!(accepts(&[&old], &running));

        assert!(rotate(&store, Step::Switch).await.unwrap());
        assert!(store.load().await.unwrap() == running);
    }

    #[tokio::test]
    async fn two_runs_at_once_do_not_mix_their_files() {
        crate::install_crypto_provider();
        let tmp = tempfile::tempdir().unwrap();
        CertificateAuthority::generate_into(tmp.path())
            .await
            .unwrap();

        let first = DiskStore::lock(tmp.path()).await.unwrap();
        let refused = DiskStore::lock(tmp.path()).await.err().expect("refused");
        assert!(refused.to_string().contains("another run is changing"));
        assert!(rotate(&first, Step::Publish).await.unwrap());

        drop(first);
        let second = DiskStore::lock(tmp.path()).await.unwrap();
        assert!(!rotate(&second, Step::Publish).await.unwrap());
        assert!(rotate(&second, Step::Switch).await.unwrap());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_next_key_on_disk_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        CertificateAuthority::generate_into(tmp.path())
            .await
            .unwrap();
        rotate(&DiskStore::new(tmp.path()), Step::Publish)
            .await
            .unwrap();
        for name in ["ca.key", "ca-next.key"] {
            let path = tmp.path().join("gateway").join(name);
            let mode = std::fs::metadata(path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }
}
