// Which gateway binary `pnpm dev` runs, and why. One place for the choice so
// the launcher (apps/gateway/dev.mjs) and its test agree.
//
// A checkout that has apps/gateway/private (a second Cargo workspace) runs
// that workspace's binary, for every edition: the private gateway features
// live only in that binary, and each one still decides for itself whether it
// applies to the configured edition. A checkout without that folder (the
// open-source build) runs the shared workspace's binary.

/** The `cargo` arguments, run from apps/gateway, and a one-line reason.
 * `hasPrivate` is a parameter so tests never read the real checkout. Both
 * builds share apps/gateway/target, and the two binaries have different
 * names so neither overwrites the other. */
export const gatewayDevCommand = (hasPrivate) => {
  if (hasPrivate)
    return {
      args: [
        "run",
        "--manifest-path",
        "private/Cargo.toml",
        "--target-dir",
        "target",
        "--bin",
        "onecli-gateway-cloud",
      ],
      reason: "the private workspace's binary (private/)",
    };
  return {
    args: ["run", "--bin", "onecli-gateway"],
    reason: "the public build (this checkout has no private/ folder)",
  };
};

/** The shared store `env` configures for this build, as `{ host, port }`,
 * or `null`. Mirrors the gateway (apps/gateway/crates/onecli-gateway/src/
 * wiring.rs `shared_store_url`): `SHARED_STORE_URL` first, then, on the
 * private build only, its own host and port settings (`own`, the names of
 * the two settings it reads, or `null` when it has none, so an existing
 * `.env` keeps working). */
export const sharedStoreFrom = ({ hasPrivate, env, own }) => {
  const url = (env.SHARED_STORE_URL ?? "").trim();
  if (url !== "") {
    try {
      const { hostname, port } = new URL(url);
      return {
        host: hostname.replace(/^\[|\]$/g, ""),
        port: Number(port || 6379),
      };
    } catch {
      return { host: "", port: 6379 };
    }
  }
  const host = hasPrivate && own ? (env[own.host] ?? "").trim() : "";
  if (host === "") return null;
  return { host, port: Number(env[own.port] || 6379) };
};

/** What `pnpm dev` does about the shared store, mirroring the gateway's own
 * boot rule (wiring.rs `check_shared_stores`): the private binary uses one
 * whenever it is configured, the public binary refuses to boot with one.
 * `"start"` = make sure a local store runs, `"refuse"` = stop before the
 * stack starts, `"skip"` = nothing to do. `needsStore` is true when the
 * build's dev profile asks for one in this configuration. */
export const sharedStorePlan = ({ hasPrivate, needsStore, storeConfigured }) => {
  if (storeConfigured && !hasPrivate) return "refuse";
  if (needsStore || storeConfigured) return "start";
  return "skip";
};
