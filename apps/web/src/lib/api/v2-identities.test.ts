import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const {
  IDENTITIES_PAGE_SIZE,
  change,
  create,
  createAuthKey,
  get,
  listAuthKeys,
  listOfVault,
  listOwnComputers,
  remove,
  revokeAuthKey,
} = await import("./v2-identities");

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "auth", "planted0123", "planted0123456789"].join("_");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const emptyPage = () => json({ data: [], nextCursor: null });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});
const url = (n = 0) => new URL(call(n).path ?? "", "http://x");

const headerNames = (init: RequestInit | undefined): string[] =>
  Object.keys(init?.headers ?? {}).map((name) => name.toLowerCase());

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2 identities client", () => {
  it("lists a vault's identities by kind, a page at a time", async () => {
    apiFetch.mockImplementation(async () => emptyPage());
    await listOfVault("v/1", { kind: "vault" });
    await listOfVault("v1", { kind: "computer", cursor: "a&b #1" });
    expect(url(0).pathname).toBe("/v2/vaults/v%2F1/identities");
    expect(call(0).init?.method).toBe("GET");
    expect(Object.fromEntries(url(0).searchParams)).toEqual({
      kind: "vault",
      limit: String(IDENTITIES_PAGE_SIZE),
    });
    expect(Object.fromEntries(url(1).searchParams)).toEqual({
      kind: "computer",
      cursor: "a&b #1",
      limit: String(IDENTITIES_PAGE_SIZE),
    });
  });

  it("lists the person's own computers, with no vault in the address", async () => {
    apiFetch.mockImplementation(async () => emptyPage());
    await listOwnComputers();
    await listOwnComputers("c2");
    await listOwnComputers(null, 10);
    expect(call(0).path).toBe("/v2/computers");
    expect(Object.fromEntries(url(1).searchParams)).toEqual({ cursor: "c2" });
    expect(Object.fromEntries(url(2).searchParams)).toEqual({ limit: "10" });
  });

  it("reads, changes and removes one by its id, encoded into one path segment", async () => {
    apiFetch.mockImplementation(async (_, init) =>
      init?.method === "DELETE"
        ? new Response(null, { status: 204 })
        : json({ id: "i1" }),
    );
    await get("../i 1");
    await change("i1", { paused: true });
    await remove("i1");
    expect(call(0).path).toBe("/v2/identities/..%2Fi%201");
    expect(call(0).init?.method).toBe("GET");
    expect(call(1).path).toBe("/v2/identities/i1");
    expect(call(1).init?.method).toBe("PATCH");
    expect(JSON.parse(String(call(1).init?.body))).toEqual({ paused: true });
    expect(call(2).path).toBe("/v2/identities/i1");
    expect(call(2).init?.method).toBe("DELETE");
  });

  // A second click or a lost answer must make one identity. Its answer
  // holds no secret, so the API may keep it for the replay.
  it("makes an identity with the try's Idempotency-Key", async () => {
    apiFetch.mockResolvedValue(json({ id: "i1" }, 201));
    await create("v1", { name: "ci-runner", description: "nightly" }, "try-1");
    expect(call().path).toBe("/v2/vaults/v1/identities");
    expect(call().init?.method).toBe("POST");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      name: "ci-runner",
      description: "nightly",
    });
    expect(new Headers(call().init?.headers).get("idempotency-key")).toBe(
      "try-1",
    );
  });

  // The API refuses the header on this call, so that no copy of the answer
  // (which holds the key) is stored for a replay.
  it("never sends an Idempotency-Key when making an auth key", async () => {
    apiFetch.mockResolvedValue(json({ id: "ak1", key: PLANTED }, 201));
    const made = await createAuthKey("i1", { name: "n", expiresInDays: 30 });
    expect(made.key).toBe(PLANTED);
    expect(call().path).toBe("/v2/identities/i1/auth-keys");
    expect(call().init?.method).toBe("POST");
    expect(headerNames(call().init)).not.toContain("idempotency-key");
  });

  it("lists an identity's auth keys, a page at a time", async () => {
    apiFetch.mockImplementation(async () => emptyPage());
    await listAuthKeys("i1");
    await listAuthKeys("i1", "c2");
    expect(call(0).path).toBe("/v2/identities/i1/auth-keys");
    expect(Object.fromEntries(url(1).searchParams)).toEqual({ cursor: "c2" });
  });

  // A DELETE carries no body: the option is a query parameter, sent only
  // when it is on.
  it("revokes an auth key, and ends its sessions only when asked", async () => {
    apiFetch.mockImplementation(
      async () => new Response(null, { status: 204 }),
    );
    await revokeAuthKey("i1", "a/k", { endSessions: false });
    await revokeAuthKey("i1", "ak1", { endSessions: true });
    expect(call(0).path).toBe("/v2/identities/i1/auth-keys/a%2Fk");
    expect(call(0).init?.method).toBe("DELETE");
    expect(call(1).path).toBe(
      "/v2/identities/i1/auth-keys/ak1?endSessions=true",
    );
    expect(call(1).init?.body).toBeUndefined();
  });

  // Every call keeps the organization `apiFetch` reads off the URL.
  it("never overrides the organization or the vault header", async () => {
    apiFetch.mockImplementation(async () => emptyPage());
    await listOfVault("v1", { kind: "vault" });
    await listOwnComputers();
    await listAuthKeys("i1");
    for (const [, init] of apiFetch.mock.calls) {
      expect(headerNames(init)).not.toContain("x-organization-id");
      expect(headerNames(init)).not.toContain("x-workspace-id");
    }
  });
});
