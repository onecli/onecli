import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayCheckResult } from "../lib/gateway-check";
import type { AgentSessionPrincipal } from "./agent-session-auth";

const stubs = vi.hoisted(() => ({
  gateway:
    vi.fn<(input: { serviceId?: string }) => Promise<GatewayCheckResult>>(),
  accounts: vi.fn(),
}));
vi.mock("../lib/gateway-check", () => ({ checkWithGateway: stubs.gateway }));
vi.mock("./agent-session-self-service", () => ({
  listAgentSessionAccounts: stubs.accounts,
}));
vi.mock("./agent-signup-service", () => ({
  askedServiceOf: (name: string) =>
    name === "gmail"
      ? { kind: "app", name }
      : name.includes(".")
        ? { kind: "host", name }
        : null,
}));
vi.mock("./service-service", () => ({
  appCheckCall: () => ({ method: "GET", url: "https://gmail.example/me" }),
}));

import { checkSessionService } from "./agent-session-check";

const WHO: AgentSessionPrincipal = {
  sessionId: "ses-1",
  tokenId: "tok-1",
  organizationId: "org-1",
  vaultId: "vault-1",
  expiresAt: null,
};

const decided = (
  decision: "allowed" | "no_service",
  serviceId: string | null,
): GatewayCheckResult => ({
  kind: "decided",
  decision,
  reason: "Why.",
  serviceId,
  rule: null,
  code: null,
  url: null,
  app: { id: "gmail", name: "Gmail" },
});
const account = (id: string, name: string, state = "working") => ({
  id,
  name,
  state,
});
const asked = () => stubs.gateway.mock.calls.map(([input]) => input.serviceId);
/** The session's accounts of the app. */
const has = (accounts: ReturnType<typeof account>[]) =>
  stubs.accounts.mockResolvedValueOnce(accounts);

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://app.example.com");
  stubs.gateway.mockReset();
  stubs.accounts.mockReset();
});

describe("a check by app", () => {
  it("names the account that is ready, and the link for one more", async () => {
    has([account("c1", "sam@acme.com")]);
    stubs.gateway.mockResolvedValue(decided("allowed", "c1"));
    await expect(checkSessionService(WHO, "gmail")).resolves.toMatchObject({
      check: {
        decision: "allowed",
        accounts: [{ id: "c1", name: "sam@acme.com", state: "working" }],
        anotherUrl:
          "https://app.example.com/v/vault-1?add=gmail&another=1&session=ses-1",
      },
    });
    expect(asked()).toEqual([undefined]);
    expect(stubs.accounts).toHaveBeenCalledWith(WHO, "gmail");
  });

  // A call that names neither of two accounts is refused, so asking about
  // one would say "unknown" of an app that works.
  it("asks about one account at a time when there are several", async () => {
    has([
      account("c0", "old@acme.com", "needs_reconnecting"),
      account("c1", "sam@acme.com"),
      account("c2", "sam@home.example"),
    ]);
    stubs.gateway
      .mockResolvedValueOnce(decided("no_service", "c1"))
      .mockResolvedValueOnce(decided("allowed", "c2"));
    const result = await checkSessionService(WHO, "gmail");
    expect(asked()).toEqual(["c1", "c2"]);
    expect(result).toMatchObject({
      check: { decision: "allowed", service: { id: "c2" } },
    });
    expect(result).toHaveProperty("check.accounts.length", 3);
  });

  it("says what holds the first back when none can be used", async () => {
    has([account("c1", "sam@acme.com"), account("c2", "sam@home.example")]);
    stubs.gateway
      .mockResolvedValueOnce(decided("no_service", "c1"))
      .mockResolvedValueOnce(decided("no_service", "c2"));
    await expect(checkSessionService(WHO, "gmail")).resolves.toMatchObject({
      check: { decision: "no_service", service: { id: "c1" } },
    });
  });

  // "No" is said of the app, so it must be true of every account.
  it("finds the one that can be used, however many are held back", async () => {
    has(Array.from({ length: 8 }, (_, i) => account(`c${i}`, `a${i}`)));
    stubs.gateway.mockImplementation(async ({ serviceId }) =>
      decided(serviceId === "c7" ? "allowed" : "no_service", serviceId ?? null),
    );
    const result = await checkSessionService(WHO, "gmail");
    expect(asked()).toHaveLength(8);
    expect(result).toMatchObject({
      check: { decision: "allowed", service: { id: "c7" } },
    });
    expect(result).toHaveProperty("check.accounts.length", 8);
  });

  it("says it was asked too often, and not the refusal before it", async () => {
    has([account("c1", "sam@acme.com"), account("c2", "sam@home.example")]);
    stubs.gateway
      .mockResolvedValueOnce(decided("no_service", "c1"))
      .mockResolvedValueOnce({ kind: "throttled", retryAfterSeconds: 9 });
    await expect(checkSessionService(WHO, "gmail")).resolves.toEqual({
      kind: "throttled",
      retryAfterSeconds: 9,
    });
  });

  it("asks no further once the gateway cannot answer", async () => {
    has([account("c1", "sam@acme.com"), account("c2", "sam@home.example")]);
    stubs.gateway.mockResolvedValue({ kind: "unknown", reason: "Down." });
    await expect(checkSessionService(WHO, "gmail")).resolves.toEqual({
      kind: "unknown",
      reason: "Down.",
    });
    expect(asked()).toEqual(["c1"]);
  });
});

it("a host has no accounts and no such link, and another name is refused", async () => {
  stubs.gateway.mockResolvedValue(decided("allowed", "k1"));
  await expect(
    checkSessionService(WHO, "api.stripe.com"),
  ).resolves.toMatchObject({ check: { accounts: [], anotherUrl: null } });
  await expect(checkSessionService(WHO, "my mail")).resolves.toBeNull();
  expect(stubs.accounts).not.toHaveBeenCalled();
});
