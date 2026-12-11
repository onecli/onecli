import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The confirm-POST origin gate. Pre-refactor it compared the Origin header
// against the localhost-DEFAULTED APP_URL constant — so every LAN self-host
// whose operator never set APP_URL got a 403 on the dashboard's confirm call.
// Now the gate is membership in the resolver's trusted-origins set: the app
// origin, its loopback twin, ONECLI_TRUSTED_ORIGINS extras, and (split-host)
// the api origin — with the dev trust-all branch honored.

vi.mock("../middleware/auth", () => ({
  auth:
    () =>
    async (
      c: { set: (k: string, v: unknown) => void },
      next: () => Promise<void>,
    ) => {
      c.set("auth", {
        userId: "u1",
        userEmail: "u1@example.test",
        organizationId: "o1",
        scope: "session",
      });
      return next();
    },
}));

const fresh = vi.hoisted(() => ({ ok: true }));
vi.mock("../lib/recent-sign-in", () => ({
  requireRecentSignIn: async () =>
    fresh.ok
      ? { ok: true }
      : { ok: false, reason: "reauthentication_required" },
}));

vi.mock("@onecli/db", () => ({ db: {} }));

// The server's pepper, on unless a test turns it off (the confirm route
// reads only this check, so the real hashing is never reached here).
const pepper = vi.hoisted(() => ({ on: true }));
vi.mock("../lib/credentials", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/credentials")>();
  return { ...real, canHashCredentials: () => pepper.on };
});

// The audit rows a confirm wrote, in order: the ones written inside the
// transaction, then the one `withAuditTx` writes from the result.
const auditRows = vi.hoisted(
  (): { resource: string; metadata: unknown }[] => [],
);
vi.mock("../services/audit-service", () => ({
  AUDIT_ACTIONS: { CREATE: "create" },
  AUDIT_RESOURCES: {
    DEVICE: "device",
    DEVICE_KEY: "device-key",
  },
  AUDIT_SOURCE: { API: "api" },
  AUDIT_STATUS: { SUCCESS: "success" },
  writeAuditRowOrThrow: async (
    _tx: unknown,
    row: { resource: string; metadata: unknown },
  ) => {
    auditRows.push({ resource: row.resource, metadata: row.metadata });
  },
  withAuditTx: async (
    op: (tx: unknown) => Promise<unknown>,
    params: (r: unknown) => { resource: string; metadata: unknown },
  ) => {
    const result = await op(undefined);
    const row = params(result);
    auditRows.push({ resource: row.resource, metadata: row.metadata });
    return result;
  },
}));

const EXPIRES = "2027-03-10T14:00:00.000Z";
/** What a plain sign-in on a new device made. */
const CONFIRMED = vi.hoisted(
  (): import("../services/cli-auth-service").ConfirmedCliAuth => ({
    device: { id: "i1", name: "Device", made: true },
    key: {
      id: "a1",
      name: "onecli login",
      expiresAt: new Date("2027-03-10T14:00:00.000Z"),
    },
    manages: true,
    replacedKeyCount: 0,
  }),
);
const confirmCliAuthSession = vi.hoisted(() => vi.fn(async () => CONFIRMED));
const createCliAuthSession = vi.hoisted(() =>
  vi.fn<
    (
      url: string,
      options: object,
    ) => Promise<{ code: string; auth_url: string }>
  >(async () => ({
    code: "c",
    auth_url: "u",
  })),
);
const isCliAuthSessionConfirmedBy = vi.hoisted(() => vi.fn(async () => false));
const firstRunVaultFor = vi.hoisted(() =>
  vi.fn<() => Promise<string | null>>(async () => null),
);
vi.mock("../services/cli-auth-service", () => ({
  createCliAuthSession,
  pollCliAuthSession: vi.fn(async () => ({ status: "pending" })),
  confirmCliAuthSession,
  firstRunVaultFor,
  isCliAuthSessionConfirmedBy,
}));
vi.mock("../services/onboarding-service", () => ({
  markOnboardingCompleteForUser: vi.fn(async () => {}),
}));
vi.mock("../services/workspace-service", () => ({
  getUserOrgsWithWorkspaces: vi.fn(async () => []),
}));

const { cliAuthRoutes } = await import("./cli-auth");
const { ServiceError } = await import("../services/errors");

const RESOLVER_ENV = [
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
] as const;

const pin = (env: Record<string, string> = {}) => {
  vi.stubEnv("NODE_ENV", env.NODE_ENV ?? "development");
  for (const key of RESOLVER_ENV) vi.stubEnv(key, env[key] ?? "");
};

const confirm = (origin?: string) =>
  cliAuthRoutes().request("/confirm", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify({ code: "code-1" }),
  });

describe("POST /confirm — origin gate", () => {
  beforeEach(() => {
    confirmCliAuthSession.mockClear();
    fresh.ok = true;
    pepper.on = true;
  });
  afterEach(() => vi.unstubAllEnvs());

  it("answers 503 naming the setting when the server cannot hash keys, and makes no key", async () => {
    pin();
    pepper.on = false;
    const res = await confirm();
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("CREDENTIAL_PEPPER_SECRET");
    expect(confirmCliAuthSession).not.toHaveBeenCalled();
    // Negative control: the same call with the pepper set confirms.
    pepper.on = true;
    expect((await confirm()).status).toBe(200);
    expect(confirmCliAuthSession).toHaveBeenCalledTimes(1);
  });

  it("passes with no Origin header (the CLI itself)", async () => {
    pin();
    expect((await confirm()).status).toBe(200);
  });

  // The zero-config LAN-403 regression pin: unconfigured installs must
  // accept their own localhost dashboard, twin included.
  it("passes the localhost defaults and the 127.0.0.1 twin when unconfigured", async () => {
    pin();
    expect((await confirm("http://localhost:10254")).status).toBe(200);
    expect((await confirm("http://127.0.0.1:10254")).status).toBe(200);
  });

  it("passes the configured external origin", async () => {
    pin({ ONECLI_EXTERNAL_URL: "http://192.0.2.10:10254" });
    expect((await confirm("http://192.0.2.10:10254")).status).toBe(200);
  });

  it("passes an ONECLI_TRUSTED_ORIGINS extra", async () => {
    pin({
      ONECLI_EXTERNAL_URL: "http://192.0.2.10:10254",
      ONECLI_TRUSTED_ORIGINS: "http://onecli.corp:10254",
    });
    expect((await confirm("http://onecli.corp:10254")).status).toBe(200);
  });

  it("passes the api origin on split hosts", async () => {
    pin({
      ONECLI_EXTERNAL_URL: "https://app.acme.com",
      API_URL: "https://api.acme.com",
    });
    expect((await confirm("https://api.acme.com")).status).toBe(200);
  });

  it("rejects an unlisted origin", async () => {
    pin({ ONECLI_EXTERNAL_URL: "http://192.0.2.10:10254" });
    expect((await confirm("https://evil.example")).status).toBe(403);
  });

  it("rejects a malformed Origin header", async () => {
    pin();
    expect((await confirm("not-an-origin")).status).toBe(403);
  });

  it("honors the dev trust-all branch", async () => {
    pin({ DEV_TRUST_ANY_AUTH_ORIGIN: "1" });
    expect((await confirm("https://anything.example")).status).toBe(200);
  });

  it("keeps the trust-all branch off in production", async () => {
    pin({ DEV_TRUST_ANY_AUTH_ORIGIN: "1", NODE_ENV: "production" });
    expect((await confirm("https://anything.example")).status).toBe(403);
  });
});

describe("POST /confirm makes a key", () => {
  beforeEach(() => {
    confirmCliAuthSession.mockClear();
    confirmCliAuthSession.mockResolvedValue(CONFIRMED);
    auditRows.length = 0;
    firstRunVaultFor.mockReset();
    firstRunVaultFor.mockResolvedValue(null);
    fresh.ok = true;
    pin();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("makes the key in the session's organization, with no workspace", async () => {
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(confirmCliAuthSession).toHaveBeenCalledWith(
      { code: "code-1", organizationId: "o1", userId: "u1" },
      // The transaction client `withAuditTx` passes (none in this mock).
      undefined,
    );
    // Not a new account: the answer is the same as before.
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("writes one audit row for each thing a plain sign-in made, with ids and names only", async () => {
    await confirm();
    expect(auditRows).toEqual([
      { resource: "device", metadata: { deviceId: "i1", name: "Device" } },
      {
        resource: "device-key",
        metadata: {
          deviceKeyId: "a1",
          deviceId: "i1",
          deviceName: "Device",
          manages: true,
          expiresAt: EXPIRES,
        },
      },
    ]);
  });

  it("a use-only sign-in on a kept device writes the device key's row alone, with what it replaced", async () => {
    confirmCliAuthSession.mockResolvedValue({
      ...CONFIRMED,
      device: { id: "i1", name: "Dana's laptop", made: false },
      manages: false,
      replacedKeyCount: 1,
    });
    await confirm();
    expect(auditRows).toEqual([
      {
        resource: "device-key",
        metadata: {
          deviceKeyId: "a1",
          deviceId: "i1",
          deviceName: "Dana's laptop",
          manages: false,
          expiresAt: EXPIRES,
          replacedKeyCount: 1,
        },
      },
    ]);
  });

  it("names the first-run vault of an account made during this sign-in", async () => {
    firstRunVaultFor.mockResolvedValue("v1");
    const res = await confirm();
    expect(await res.json()).toEqual({ status: "ok", firstRunVaultId: "v1" });
    expect(firstRunVaultFor).toHaveBeenCalledWith({
      code: "code-1",
      organizationId: "o1",
      userId: "u1",
    });
  });

  it("still confirms when the first-run read fails: the key is made", async () => {
    firstRunVaultFor.mockRejectedValue(new Error("db down"));
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("needs a recent sign-in", async () => {
    fresh.ok = false;
    const res = await confirm();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: { code: "reauthentication_required" },
    });
    expect(confirmCliAuthSession).not.toHaveBeenCalled();
  });

  it("refuses a body with no code", async () => {
    const res = await cliAuthRoutes().request("/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(400);
    expect(confirmCliAuthSession).not.toHaveBeenCalled();
  });

  it("answers a second Confirm by the same person as the same success", async () => {
    confirmCliAuthSession.mockRejectedValueOnce(
      new ServiceError("CONFLICT", "Session already confirmed"),
    );
    isCliAuthSessionConfirmedBy.mockResolvedValueOnce(true);
    firstRunVaultFor.mockResolvedValue("v1");
    const res = await confirm();
    expect(res.status).toBe(200);
    expect(isCliAuthSessionConfirmedBy).toHaveBeenCalledWith({
      code: "code-1",
      organizationId: "o1",
      userId: "u1",
    });
    // A reload carries on as the first click did.
    expect(await res.json()).toEqual({ status: "ok", firstRunVaultId: "v1" });
  });

  it("keeps any other conflict a refusal, as too many devices of one name", async () => {
    confirmCliAuthSession.mockRejectedValueOnce(
      new ServiceError(
        "CONFLICT",
        "Too many devices with this name. Sign some out, then try again.",
      ),
    );
    const res = await confirm();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Too many devices with this name. Sign some out, then try again.",
    });
  });
});

describe("POST /session: which agent signs in", () => {
  beforeEach(() => createCliAuthSession.mockClear());
  const start = (body?: string) =>
    cliAuthRoutes().request("/session", {
      method: "POST",
      headers: body ? { "content-type": "application/json" } : {},
      body,
    });

  it("keeps the kind the CLI sends", async () => {
    expect((await start('{"kind":"claude"}')).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: "claude",
      useOnly: false,
      deviceName: null,
      deviceId: null,
    });
  });

  it("asks for no API key with use_only", async () => {
    expect((await start('{"kind":"codex","use_only":true}')).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: "codex",
      useOnly: true,
      deviceName: null,
      deviceId: null,
    });
  });

  it("keeps the device's name, trimmed, and the id it says it has", async () => {
    const body = { device_name: "  Dana's laptop ", device_id: "i1" };
    expect((await start(JSON.stringify(body))).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: null,
      useOnly: false,
      deviceName: "Dana's laptop",
      deviceId: "i1",
    });
  });

  it("ignores the old computer_name and identity_id fields", async () => {
    const body = { computer_name: "laptop", identity_id: "i1" };
    expect((await start(JSON.stringify(body))).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: null,
      useOnly: false,
      deviceName: null,
      deviceId: null,
    });
  });

  it.each([
    ["an empty name", { device_name: "" }],
    ["a name of 65 characters", { device_name: "x".repeat(65) }],
    ["a name with a control character", { device_name: "lap\u0007top" }],
    ["a name that is not a string", { device_name: 7 }],
    ["an empty id", { device_id: "" }],
    ["an id of 65 characters", { device_id: "x".repeat(65) }],
    ["an id that is not a string", { device_id: { id: "i1" } }],
  ])("drops %s and keeps the rest of the sign-in", async (_what, odd) => {
    const body = { kind: "claude", use_only: true, ...odd };
    expect((await start(JSON.stringify(body))).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: "claude",
      useOnly: true,
      deviceName: null,
      deviceId: null,
    });
  });

  it("reads an odd use_only as false, never refusing the sign-in", async () => {
    expect((await start('{"use_only":"yes"}')).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: null,
      useOnly: false,
      deviceName: null,
      deviceId: null,
    });
  });

  it("works with no body, as an older CLI sends", async () => {
    expect((await start()).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toEqual({
      agentKind: null,
      useOnly: false,
      deviceName: null,
      deviceId: null,
    });
  });

  it("drops an odd kind instead of refusing the sign-in", async () => {
    expect((await start('{"kind":"Claude Code; rm -rf"}')).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toMatchObject({
      agentKind: null,
    });
  });

  it("takes the kinds the CLI's own check passes, dots and underscores too", async () => {
    expect((await start('{"kind":"my_agent.v2"}')).status).toBe(200);
    expect(createCliAuthSession.mock.calls[0]?.[1]).toMatchObject({
      agentKind: "my_agent.v2",
    });
  });
});
