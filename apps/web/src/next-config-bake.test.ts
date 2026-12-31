import { existsSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

// The build-time env bake in next.config.js: full URLs pass through (what a
// cloud build sends), and a var-less build (the published self-host images)
// bakes nothing. Nothing pinned this before — the only proof the cloud bundle
// baked the right origins was a deployed image.
//
// Web has no hermetic-env setup, so every case deletes the ambient inputs
// itself and re-imports the config fresh.

const INPUTS = [
  "NEXT_PUBLIC_API_URL",
  "NEXT_PUBLIC_GATEWAY_API_URL",
  "API_DOMAIN",
  "GATEWAY_API_DOMAIN",
  "NEXT_PUBLIC_EDITION",
  "APP_VERSION",
  "ONECLI_COMPRESS",
] as const;

const orig: Record<string, string | undefined> = {};
for (const key of INPUTS) orig[key] = process.env[key];

const loadBake = async (
  env: Partial<Record<(typeof INPUTS)[number], string>>,
) => {
  vi.resetModules();
  for (const key of INPUTS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const config = (await import("../next.config.js")).default;
  return config.env as Record<string, string>;
};

afterEach(() => {
  for (const key of INPUTS) {
    if (orig[key] === undefined) delete process.env[key];
    else process.env[key] = orig[key];
  }
});

describe("next.config.js env bake", () => {
  // No localhost bake, deliberately: env{} keys inline into the SERVER
  // bundle too, where a baked localhost would read as a configured override
  // and beat the resolver's runtime derivation (proven live: a prebuilt
  // image advertised localhost:10256 regardless of ONECLI_EXTERNAL_URL).
  it("bakes NOTHING when no value was provided (published self-host images)", async () => {
    const env = await loadBake({});
    expect(env).not.toHaveProperty("NEXT_PUBLIC_API_URL");
    expect(env).not.toHaveProperty("NEXT_PUBLIC_GATEWAY_API_URL");
    expect(env.NEXT_PUBLIC_EDITION).toBe("onprem");
  });

  it("passes full URLs through verbatim (the cloud CI path)", async () => {
    const env = await loadBake({
      NEXT_PUBLIC_API_URL: "https://api.onecli.sh",
      NEXT_PUBLIC_GATEWAY_API_URL: "https://api.onecli.sh",
      NEXT_PUBLIC_EDITION: "cloud",
    });
    expect(env.NEXT_PUBLIC_API_URL).toBe("https://api.onecli.sh");
    expect(env.NEXT_PUBLIC_GATEWAY_API_URL).toBe("https://api.onecli.sh");
  });

  // The old bare-domain vars are gone: a build that still passes only them
  // bakes nothing, and the runtime resolver answers instead.
  it("ignores the removed API_DOMAIN and GATEWAY_API_DOMAIN", async () => {
    const env = await loadBake({
      API_DOMAIN: "api.onecli.sh",
      GATEWAY_API_DOMAIN: "api.onecli.sh",
    });
    expect(env).not.toHaveProperty("NEXT_PUBLIC_API_URL");
    expect(env).not.toHaveProperty("NEXT_PUBLIC_GATEWAY_API_URL");
  });
});

describe("next.config.js build flags", () => {
  const load = async (
    env: Partial<Record<(typeof INPUTS)[number], string>>,
  ) => {
    vi.resetModules();
    for (const key of INPUTS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    return (await import("../next.config.js")).default;
  };

  it("compresses by default and not when the build turns it off", async () => {
    expect((await load({})).compress).toBe(true);
    expect((await load({ ONECLI_COMPRESS: "0" })).compress).toBe(false);
  });

  it("fails the build on a value it does not know", async () => {
    await expect(load({ ONECLI_COMPRESS: "off" })).rejects.toThrow(
      /ONECLI_COMPRESS must be/,
    );
  });

  // The cloud image is the only build that turns compression off. It sets
  // that as fixed ENV in its builder stage, so the config it builds is the
  // one below. Dropping the line fails here, not in production.
  // A build without Dockerfile.cloud skips the case.
  const cloudDockerfile = new URL("../Dockerfile.cloud", import.meta.url);
  it.skipIf(!existsSync(cloudDockerfile))(
    "is what the cloud image builds with",
    async () => {
      const docker = readFileSync(cloudDockerfile, "utf8");
      const builder = docker
        .split(/^FROM /m)
        .find((s) => / AS builder/.test(s));
      const set = Object.fromEntries(
        [...(builder ?? "").matchAll(/^ENV (ONECLI_[A-Z_]+)=(\S+)$/gm)].map(
          (m) => [m[1], m[2]],
        ),
      );
      expect(set).toEqual({ ONECLI_COMPRESS: "0" });
      const config = await load({
        ...set,
        NEXT_PUBLIC_API_URL: "https://api.onecli.sh",
        NEXT_PUBLIC_GATEWAY_API_URL: "https://api.onecli.sh",
      });
      expect(config.compress).toBe(false);
      const env = config.env as Record<string, string>;
      expect(env.NEXT_PUBLIC_API_URL).toBe("https://api.onecli.sh");
      expect(env.NEXT_PUBLIC_GATEWAY_API_URL).toBe("https://api.onecli.sh");
    },
  );
});

describe("next.config.js rewrites guard", () => {
  const loadConfig = async (
    env: Partial<Record<(typeof INPUTS)[number], string>>,
    nodeEnv?: string,
  ) => {
    vi.resetModules();
    if (nodeEnv) vi.stubEnv("NODE_ENV", nodeEnv);
    for (const key of INPUTS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) process.env[key] = value;
    return (await import("../next.config.js")).default;
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The single-origin dev proxy is edition-agnostic on purpose — cloud dev
  // behind one tunnel needs it exactly like onprem dev — while production of
  // BOTH editions must never bake it. The guard is solely `!isDev`, so pin
  // both arms: restoring the old `isCloud ||` term (plausible in an OSS
  // merge-back) or dropping the guard must fail here first.
  it("bakes no rewrites outside development, either edition", async () => {
    // NODE_ENV under vitest is not "development", so this is the build arm.
    expect((await loadConfig({})).rewrites).toBeUndefined();
    expect(
      (await loadConfig({ NEXT_PUBLIC_EDITION: "cloud" })).rewrites,
    ).toBeUndefined();
  });

  it("defines the dev proxy in development regardless of edition", async () => {
    expect((await loadConfig({}, "development")).rewrites).toBeTypeOf(
      "function",
    );
    expect(
      (await loadConfig({ NEXT_PUBLIC_EDITION: "cloud" }, "development"))
        .rewrites,
    ).toBeTypeOf("function");
  });

  // The dev proxy's hand list of the api's paths, held to the one definition
  // (`api-surface.ts`): a new api prefix must be proxied in dev too.
  it("proxies every path of the api to the api in development", async () => {
    const {
      API_SURFACE_PREFIXES,
      OAUTH_AUTHORIZATION_SERVER_PATH,
      OAUTH_PROTECTED_RESOURCE_PREFIX,
    } = await import("@onecli/api/lib/api-surface");
    const { BETTER_AUTH_BASE_PATH } =
      await import("@onecli/api/lib/better-auth-contract");
    vi.stubEnv("INTERNAL_API_URL", "http://api.test");
    const { rewrites } = await loadConfig({}, "development");
    const answer = await rewrites?.();
    const afterFiles =
      !answer || Array.isArray(answer) ? [] : (answer.afterFiles ?? []);
    const toApi = afterFiles
      .filter((rule) => rule.destination.startsWith("http://api.test/"))
      .map((rule) => rule.source);

    expect(API_SURFACE_PREFIXES).toContain("/mcp");
    expect(toApi.sort()).toEqual(
      [
        ...[
          ...API_SURFACE_PREFIXES,
          BETTER_AUTH_BASE_PATH,
          OAUTH_PROTECTED_RESOURCE_PREFIX,
        ].map((prefix) => `${prefix}/:path*`),
        OAUTH_AUTHORIZATION_SERVER_PATH,
      ].sort(),
    );
  });
});

describe("next.config.js reads the build setting like the shared parser", () => {
  it("agrees with parseEdition on every spelling", async () => {
    const { isHostedSetting } = await import("../next.config.js");
    const { parseEdition } = await import("@onecli/api/lib/edition");
    for (const raw of [
      undefined,
      "",
      "cloud",
      "Cloud",
      " cloud ",
      "CLOUD\n",
      "onprem",
      "oss",
      "clouds",
    ]) {
      expect(isHostedSetting(raw), JSON.stringify(raw)).toBe(
        parseEdition(raw).edition === "cloud",
      );
    }
  });
});
