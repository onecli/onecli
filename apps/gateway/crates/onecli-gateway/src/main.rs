//! The `onecli-gateway` binary: the gateway with the default hooks, which add
//! no backend beyond what every build has. Stored secrets use local AES, so
//! `SECRET_ENCRYPTION_KEY` is required (see `onecli_gateway::run`).

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    onecli_gateway::run(onecli_gateway::Hooks::default()).await
}
