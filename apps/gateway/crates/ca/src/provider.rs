//! The rustls crypto provider every TLS lane of the gateway runs on.

use std::sync::Once;

use rustls::crypto::CryptoProvider;
use rustls::NamedGroup;

/// Make aws-lc-rs the process-default rustls provider. Safe to call again.
///
/// Every TLS config the gateway builds, client or server, and reqwest's, is on
/// the process default (`ClientConfig::builder()`, `ServerConfig::builder()`),
/// so this one call decides the key exchange with agents and with the hosts
/// they call. As a client the gateway offers the hybrid post-quantum group
/// X25519MLKEM768 first and sends a plain X25519 share beside it: a server
/// that knows the hybrid uses it, and one that does not still connects in a
/// single round trip. As a server it takes the first group in the client's
/// own order that it supports: the hybrid from a client that ranks it first.
///
/// `GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE` leaves the hybrid group out,
/// for a peer that cannot take the larger ClientHello it makes.
///
/// # Panics
///
/// If another provider is already the process default. Nothing in the gateway
/// installs one, so that is a bug to stop on at startup rather than run
/// through on a provider nobody chose.
pub fn install_crypto_provider() {
    static INSTALL: Once = Once::new();
    INSTALL.call_once(|| {
        provider(common::tls_switch::post_quantum_disabled_from_env())
            .install_default()
            .expect("no rustls CryptoProvider is installed before the gateway's");
    });
}

/// aws-lc-rs, with its hybrid group or without it.
///
/// The hybrid key share makes a ClientHello about 1.5 KB, which no longer
/// fits one TCP segment. A server or a network device that reads only the
/// first segment resets such a handshake. The gateway does not retry on a
/// smaller hello, since anyone on the path could force that retry with a
/// reset, so leaving the group out is the operator's call.
fn provider(classical_only: bool) -> CryptoProvider {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    if classical_only {
        provider
            .kx_groups
            .retain(|group| group.name() != NamedGroup::X25519MLKEM768);
    }
    provider
}

#[cfg(test)]
mod tests {
    use super::{install_crypto_provider, provider};
    use rustls::crypto::CryptoProvider;
    use rustls::NamedGroup;

    fn groups(provider: &CryptoProvider) -> Vec<NamedGroup> {
        provider.kx_groups.iter().map(|g| g.name()).collect()
    }

    /// What the whole change rests on: the group the gateway offers first is
    /// the hybrid one. A build that lost the provider or its
    /// `prefer-post-quantum` feature would put a classical group here.
    #[test]
    fn the_installed_provider_offers_the_hybrid_group_first() {
        install_crypto_provider();
        install_crypto_provider();

        let installed = CryptoProvider::get_default().expect("a provider is installed");
        assert_eq!(groups(installed).first(), Some(&NamedGroup::X25519MLKEM768));
    }

    #[test]
    fn classical_only_drops_the_hybrid_group_and_nothing_else() {
        let classical = groups(&provider(true));
        assert!(!classical.contains(&NamedGroup::X25519MLKEM768));

        let mut expected = groups(&provider(false));
        expected.retain(|group| *group != NamedGroup::X25519MLKEM768);
        assert_eq!(classical, expected);
        assert_eq!(classical.first(), Some(&NamedGroup::X25519));
    }
}
