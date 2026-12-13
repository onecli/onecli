import { afterEach, describe, expect, it, vi } from "vitest";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import {
  createOnpremAuth,
  isForeignOrigin,
  trustedOrigins,
} from "./better-auth";
import {
  NO_PROVIDER_TOKENS,
  PROVIDER_TOKEN_PATHS,
  SESSION_COOKIE_NAMES,
  readExternalAuthId,
} from "./better-auth-contract";

// The cookie NAME is a contract between three independent implementations:
// this configuration issues it, the browser client reads it back, and the Rust
// gateway hardcodes the same strings because it cannot import them. Nothing
// else pins it — the library derives the name from a cookie prefix and a
// "secure cookies" decision that, left to its defaults, follows NODE_ENV.
// Both Docker images bake NODE_ENV=production while the stock self-host URL is
// plain HTTP, so an unpinned deployment would issue a `__Secure-` cookie that
// browsers refuse to send back over http:// — a login that silently never
// completes.

const secret = "test-better-auth-secret-test-better-auth-secret";

const sessionCookieFor = async (baseURL: string, cookieDomain?: string) => {
  const auth = createOnpremAuth({ secret, baseURL, cookieDomain });
  const context = await auth.$context;
  return context.authCookies.sessionToken;
};

const cookieNameFor = async (baseURL: string): Promise<string> =>
  (await sessionCookieFor(baseURL)).name;

// The whole refusal, so a test fails if it still names a vendor.
const REFUSAL =
  "better-auth is the self-hosted identity layer; cloud authenticates with the hosted sign-in.";

describe("onprem auth configuration", () => {
  it("names the session cookie exactly what the gateway looks for", async () => {
    await expect(cookieNameFor("http://localhost:10256")).resolves.toBe(
      "better-auth.session_token",
    );
    await expect(cookieNameFor("https://api.example.com")).resolves.toBe(
      "__Secure-better-auth.session_token",
    );
  });

  it("issues only cookie names the shared contract declares", async () => {
    // The gateway accepts exactly these two, most specific first.
    for (const baseURL of [
      "http://localhost:10256",
      "https://api.example.com",
    ]) {
      expect(SESSION_COOKIE_NAMES).toContain(await cookieNameFor(baseURL));
    }
  });

  it("kills every session when a password is reset", () => {
    // Registration is open and addresses are unverified, so an account may
    // have been created by someone squatting another person's email. The
    // reset is how the real owner reclaims it — a session that survived it
    // would leave the squatter inside the reclaimed account.
    const auth = createOnpremAuth({
      secret,
      baseURL: "http://localhost:10256",
    });
    expect(auth.options.emailAndPassword?.revokeSessionsOnPasswordReset).toBe(
      true,
    );
  });

  it("keeps a refused sign-up an error, never a 200 with no session", () => {
    // Either flag makes the library answer a sign-up for a taken address
    // with 200 and a null token, and since 1.7 it answers our creation
    // hook's own 403 (the one-person and upgrade-window refusals) that way
    // too: the dashboard would show a refused sign-up as done.
    const auth = createOnpremAuth({
      secret,
      baseURL: "http://localhost:10256",
    });
    const signUp: BetterAuthOptions["emailAndPassword"] =
      auth.options.emailAndPassword;
    expect(signUp?.requireEmailVerification).toBeUndefined();
    expect(signUp?.autoSignIn).toBeUndefined();
  });

  it("stamps cookieDomain into the cookie attributes without touching the rest", async () => {
    // The Domain attribute is what lets sibling subdomains (dashboard on the
    // parent, API on api.*) share a session. Everything else is a contract
    // pinned elsewhere: the NAME is what the gateway greps for, and Lax is
    // the CSRF stance — neither may drift when a deployment turns this on.
    const spanning = await sessionCookieFor(
      "https://api.onecli.example.com",
      "onecli.example.com",
    );
    expect(spanning.attributes.domain).toBe("onecli.example.com");
    expect(spanning.attributes.sameSite).toBe("lax");
    expect(spanning.name).toBe("__Secure-better-auth.session_token");

    const hostOnly = await sessionCookieFor("https://api.onecli.example.com");
    expect(hostOnly.attributes.domain).toBeUndefined();
    expect(hostOnly.attributes.sameSite).toBe("lax");
  });

  it("refuses to run without a secret rather than signing with a default one", () => {
    // better-auth would otherwise fall back to a documented development
    // secret, and anyone could forge a session cookie for the deployment.
    expect(() =>
      createOnpremAuth({ secret: "", baseURL: "http://localhost:10256" }),
    ).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("is never built on cloud, which authenticates with the hosted sign-in", async () => {
    vi.resetModules();
    const caps = await import("./build-capabilities");
    const saved = caps.forgetBuildCapabilities();
    (await import("../testing/build-capabilities")).installTestCapabilities(
      true,
    );
    const { getOnpremAuth } = await import("./better-auth");

    // The api-server guards the mount on the edition; this is the second
    // lock, so a future caller cannot quietly stand up a second identity
    // system beside the hosted sign-in.
    expect(() => getOnpremAuth()).toThrow(REFUSAL);
    caps.restoreBuildCapabilities(saved);
    vi.resetModules();
  });

  it("fails closed: private code loaded, nothing installed, never built", async () => {
    vi.resetModules();
    const caps = await import("./build-capabilities");
    const saved = caps.forgetBuildCapabilities();
    caps.notePrivateBuild();
    const { getOnpremAuth } = await import("./better-auth");
    expect(() => getOnpremAuth()).toThrow(REFUSAL);
    caps.restoreBuildCapabilities(saved);
    vi.resetModules();
  });

  it("reads identity only from a usable externalAuthId", () => {
    expect(readExternalAuthId({ externalAuthId: "ba:1" })).toBe("ba:1");
    // A row without one predates the guarantee: it is not an identity.
    expect(readExternalAuthId({})).toBeNull();
    expect(readExternalAuthId({ externalAuthId: "" })).toBeNull();
    expect(readExternalAuthId({ externalAuthId: 42 })).toBeNull();
  });
});

// Asserted on the returned list, never through better-auth's HTTP handler:
// under NODE_ENV=test the library silently sets skipOriginCheck, so an
// end-to-end accept/deny test would pass no matter what this returns.
describe("trustedOrigins", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // trustedOrigins() reads the resolver's env surface, and a developer's
  // shell can export any of it into vitest through turbo's passthrough —
  // NODE_ENV especially (a shell with NODE_ENV=production would otherwise
  // silently flip the belt). So pin EVERY input each case; NODE_ENV defaults
  // to "development" here so the dev-flag cases exercise the flag rather
  // than the production belt.
  const pin = (env: Record<string, string>) => {
    vi.stubEnv("NODE_ENV", env.NODE_ENV ?? "development");
    for (const key of [
      "ONECLI_EXTERNAL_URL",
      "APP_URL",
      "NEXT_PUBLIC_APP_URL",
      "API_URL",
      "NEXT_PUBLIC_API_URL",
      "GATEWAY_API_URL",
      "NEXT_PUBLIC_GATEWAY_API_URL",
      "ONECLI_BIND_HOST",
      "ONECLI_APP_PORT",
      "ONECLI_API_PORT",
      "ONECLI_GATEWAY_PORT",
      "ONECLI_TRUSTED_ORIGINS",
      "DEV_TRUST_ANY_AUTH_ORIGIN",
    ]) {
      vi.stubEnv(key, env[key] ?? "");
    }
  };

  it("trusts every origin under the dev flag", () => {
    pin({ DEV_TRUST_ANY_AUTH_ORIGIN: "1" });
    expect(trustedOrigins()).toEqual(["*"]);
  });

  it("ignores the dev flag when NODE_ENV is production — the belt is load-bearing", () => {
    // Mutation test: deleting the NODE_ENV guard in trustedOrigins() must
    // fail exactly this case. The flag should never reach production (only
    // the pnpm dev launchers load .env.dev), but a leaked env var must not
    // be able to open the origin check there.
    pin({
      DEV_TRUST_ANY_AUTH_ORIGIN: "1",
      NODE_ENV: "production",
      APP_URL: "https://onecli.example.com",
    });
    expect(trustedOrigins()).toEqual(["https://onecli.example.com"]);
  });

  it("returns the configured dashboard origin (no twin for a real host)", () => {
    pin({ APP_URL: "https://onecli.example.com" });
    expect(trustedOrigins()).toEqual(["https://onecli.example.com"]);
  });

  it("prefers ONECLI_EXTERNAL_URL over the APP_URL alias", () => {
    pin({
      ONECLI_EXTERNAL_URL: "https://canonical.example.com",
      APP_URL: "https://alias.example.com",
    });
    expect(trustedOrigins()).toEqual(["https://canonical.example.com"]);
  });

  // The zero-config contract: a prebuilt image cannot know its address, so
  // the defaults (and their loopback twins — an operator typing 127.0.0.1
  // where the config says localhost) must let the stock install sign in.
  // The pre-refactor `undefined` here meant better-auth trusted only its own
  // baseURL origin, and the compose file papered over it by always seeding
  // APP_URL from the bind host; that seed is gone.
  it("trusts the localhost defaults (and warns) when nothing is configured", () => {
    pin({});
    expect(trustedOrigins()).toEqual([
      "http://localhost:10254",
      "http://127.0.0.1:10254",
    ]);
  });

  it("merges ONECLI_TRUSTED_ORIGINS extras", () => {
    pin({
      ONECLI_EXTERNAL_URL: "http://192.0.2.10:10254",
      ONECLI_TRUSTED_ORIGINS: "http://onecli.corp:10254",
    });
    expect(trustedOrigins()).toEqual([
      "http://192.0.2.10:10254",
      "http://onecli.corp:10254",
    ]);
  });

  it("adds the api origin on split hosts", () => {
    pin({
      ONECLI_EXTERNAL_URL: "https://app.acme.com",
      API_URL: "https://api.acme.com",
    });
    expect(trustedOrigins()).toEqual([
      "https://app.acme.com",
      "https://api.acme.com",
    ]);
  });

  it("isForeignOrigin refuses another page and passes no Origin", () => {
    pin({ ONECLI_EXTERNAL_URL: "https://app.acme.com" });
    expect(isForeignOrigin(undefined)).toBe(false);
    expect(isForeignOrigin("https://app.acme.com")).toBe(false);
    expect(isForeignOrigin("https://app.acme.com/")).toBe(false);
    expect(isForeignOrigin("https://evil.acme.com")).toBe(true);
    expect(isForeignOrigin("null")).toBe(true);
  });

  it("isForeignOrigin trusts every page under the dev flag", () => {
    pin({ DEV_TRUST_ANY_AUTH_ORIGIN: "1" });
    expect(isForeignOrigin("https://evil.example")).toBe(false);
  });
});

describe("a provider's sign-in tokens", () => {
  const build = () =>
    createOnpremAuth({ secret, baseURL: "http://localhost:10256" });

  /** Every route the library serves, by the path it compares. */
  const libraryPaths = (auth: ReturnType<typeof build>): string[] =>
    Object.values(auth.api).flatMap((endpoint) =>
      "path" in endpoint && typeof endpoint.path === "string"
        ? [endpoint.path]
        : [],
    );

  it("turns off exactly the three routes that hand them back", () => {
    expect(build().options.disabledPaths).toEqual([
      "/get-access-token",
      "/refresh-token",
      "/account-info",
    ]);
    expect([...PROVIDER_TOKEN_PATHS]).toEqual(build().options.disabledPaths);
  });

  it("names routes the library really has", () => {
    // A path is matched as text. If an upgrade renames one of these routes,
    // the old name here turns nothing off and the route is back on. This
    // fails first.
    const paths = libraryPaths(build());
    expect(paths.length).toBeGreaterThan(20);
    for (const path of PROVIDER_TOKEN_PATHS) expect(paths).toContain(path);
  });

  it("knows every library route by name, so a new one is looked at", () => {
    // An upgrade that adds a route fails here until someone decides whether
    // it hands a stored token back.
    expect(libraryPaths(build()).sort()).toEqual(
      [
        "/account-info",
        "/callback/:id",
        "/change-email",
        "/change-password",
        "/delete-user",
        "/delete-user/callback",
        "/error",
        "/get-access-token",
        "/get-session",
        "/link-social",
        "/list-accounts",
        "/list-sessions",
        "/ok",
        "/refresh-token",
        "/request-password-reset",
        "/reset-password",
        "/reset-password/:token",
        "/revoke-other-sessions",
        "/revoke-session",
        "/revoke-sessions",
        "/send-verification-email",
        "/sign-in/email",
        "/sign-in/social",
        "/sign-out",
        "/sign-up/email",
        "/unlink-account",
        "/update-session",
        "/update-user",
        "/verify-email",
        "/verify-password",
      ].sort(),
    );
  });

  it("blanks the three fields on every account write, and only those", async () => {
    const hooks = build().options.databaseHooks?.account;
    const blank = { accessToken: null, refreshToken: null, idToken: null };
    expect(NO_PROVIDER_TOKENS).toEqual(blank);

    // The library merges what a hook returns over the row it is writing, so
    // a hook that returns the blanks whatever the row holds clears them.
    // Neither hook reads the row.
    expect(await hooks?.create?.before()).toEqual({ data: blank });
    expect(await hooks?.update?.before()).toEqual({ data: blank });
  });

  it("does not keep them in a cookie either", () => {
    const account: BetterAuthOptions["account"] = build().options.account;
    expect(account?.storeAccountCookie).toBeUndefined();
  });
});

describe("Google account linking posture", () => {
  it("states implicit linking and allows different session emails", () => {
    const auth = createOnpremAuth({
      secret,
      baseURL: "http://localhost:10256",
    });
    const linking = auth.options.account?.accountLinking;
    expect(linking?.enabled).toBe(true);
    expect(linking?.allowDifferentEmails).toBe(true);
  });

  // Mutation-style pins for the two linking fences (better-auth 1.7.30,
  // oauth2/link-account.mjs). Both keys must stay ABSENT — each has exactly
  // one effect, and it is the dangerous one:
  //
  // - trustedProviders waives the PROVIDER-side email_verified check. Real
  //   Google sign-ins carry email_verified: true and link without it; the
  //   waiver only admits identities Google refused to vouch for — an
  //   account-takeover path against verified local accounts.
  // - requireLocalEmailVerified (default true) refuses linking into an
  //   unverified LOCAL account. Registration is open on self-host, so an
  //   attacker can pre-register a victim's email with a password; this
  //   default is what keeps that squatter account from absorbing the
  //   victim's Google identity. (Deprecated upstream in favor of becoming
  //   unconditional — when a version bump deletes the key from the type,
  //   delete this pin; the fence got stronger, not weaker.)
  it("never loosens either linking fence below the library default", () => {
    const auth = createOnpremAuth({
      secret,
      baseURL: "http://localhost:10256",
    });
    // Widened to the library's own option type: the configured literal does
    // not carry these keys at all (which is the point), so the property
    // reads need the full shape to type-check.
    const linking: NonNullable<BetterAuthOptions["account"]>["accountLinking"] =
      auth.options.account?.accountLinking;
    expect(linking?.trustedProviders).toBeUndefined();
    expect(linking?.requireLocalEmailVerified).toBeUndefined();
  });
});

// The library reads BETTER_AUTH_SECRETS (a versioned list, for rotating the
// secret) on its own, and signs with the list's first entry over the
// `secret` it is given. The gateway checks session cookies with
// BETTER_AUTH_SECRET alone, so a list would sign every cookie with a key the
// gateway does not know. The identity layer refuses to build instead.
describe("a BETTER_AUTH_SECRETS list", () => {
  const listSecret = "list-secret-list-secret-list-secret-list";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is what the library signs with, over the secret it is given", async () => {
    // The reason for the refusal below. When a library version stops
    // reading the list, this fails, and the refusal can go.
    vi.stubEnv("BETTER_AUTH_SECRETS", `1:${listSecret}`);
    const context = await betterAuth({
      secret,
      baseURL: "http://localhost:10256",
      telemetry: { enabled: false },
    }).$context;
    expect(context.secret).toBe(listSecret);
    expect(context.secret).not.toBe(secret);
  });

  it("stops the identity layer from building", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", `1:${listSecret}`);
    expect(() =>
      createOnpremAuth({ secret, baseURL: "http://localhost:10256" }),
    ).toThrow(/BETTER_AUTH_SECRETS is set/);
  });

  it("leaves the identity layer signing with the secret it is given when unset", async () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", "");
    const context = await createOnpremAuth({
      secret,
      baseURL: "http://localhost:10256",
    }).$context;
    expect(context.secret).toBe(secret);
  });
});

// The self-hosted sign-in takes its secret by the same rule the gateway checks
// cookies with: BETTER_AUTH_SECRET, or AUTH_SECRET when that is unset or blank
// (`sessionSecret`). Before, it read BETTER_AUTH_SECRET alone, so an install
// with only AUTH_SECRET passed the dashboard's setup check and the gateway,
// then failed every sign-in.
describe("the secret the self-hosted sign-in signs with", () => {
  const bothSecret = "better-auth-secret-better-auth-secret-better";
  const fallbackSecret = "auth-secret-auth-secret-auth-secret-auth-secret";

  const signingSecret = async (): Promise<string> => {
    vi.resetModules();
    const caps = await import("./build-capabilities");
    const saved = caps.forgetBuildCapabilities();
    (await import("../testing/build-capabilities")).installTestCapabilities(
      false,
    );
    try {
      const { getOnpremAuth } = await import("./better-auth");
      return (await getOnpremAuth().$context).secret;
    } finally {
      caps.restoreBuildCapabilities(saved);
      vi.resetModules();
    }
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is AUTH_SECRET when BETTER_AUTH_SECRET is blank", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("AUTH_SECRET", fallbackSecret);
    await expect(signingSecret()).resolves.toBe(fallbackSecret);
  }, 30_000);

  it("is AUTH_SECRET when BETTER_AUTH_SECRET is unset", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    vi.stubEnv("AUTH_SECRET", fallbackSecret);
    await expect(signingSecret()).resolves.toBe(fallbackSecret);
  }, 30_000);

  it("is BETTER_AUTH_SECRET when both are set", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", bothSecret);
    vi.stubEnv("AUTH_SECRET", fallbackSecret);
    await expect(signingSecret()).resolves.toBe(bothSecret);
  }, 30_000);

  it("refuses to build with neither, naming BETTER_AUTH_SECRET", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", " ");
    vi.stubEnv("AUTH_SECRET", "");
    await expect(signingSecret()).rejects.toThrow(/Set BETTER_AUTH_SECRET/);
  }, 30_000);
});
