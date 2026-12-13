import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/**
 * Send server-side `fetch` through `HTTP(S)_PROXY` when one is set.
 *
 * Node's built-in fetch ignores the proxy variables unless NODE_USE_ENV_PROXY
 * is set, and even then loading the npm `undici` (a dependency of this
 * package) replaces the global dispatcher with a plain Agent, so on Node 22
 * every server-side fetch goes direct. A host with egress only through a
 * forward proxy then fails every outbound call (GitHub App token exchange,
 * OAuth callbacks, LLM and app APIs) with "fetch failed".
 *
 * Call once at process start. With no proxy variable set it does nothing.
 * `NO_PROXY` is honoured, so localhost, postgres and the gateway stay direct.
 * A later load of another undici copy keeps this dispatcher: undici installs
 * its default Agent only when no global dispatcher is set.
 */
export const installEnvProxy = () => {
  if (!PROXY_VARS.some((name) => process.env[name])) return false;
  setGlobalDispatcher(new EnvHttpProxyAgent());
  return true;
};
