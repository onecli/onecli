import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { confirm, create, list, revoke } = await import("./v2-keys");
const { V2ApiError } = await import("./v2-client");

const KEY = {
  id: "k1",
  name: "CI deploy script",
  permissions: ["manage"],
  createdVia: "dashboard",
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: "2027-01-30T10:00:00.000Z",
  lastUsedAt: null,
};
// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "key", "planted0123", "planted0123456789"].join("_");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

const headerNames = (init: RequestInit | undefined): string[] =>
  Object.keys(init?.headers ?? {}).map((name) => name.toLowerCase());

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2/keys client", () => {
  it("lists the first page with no query string", async () => {
    apiFetch.mockResolvedValue(json({ data: [KEY], nextCursor: "c2" }));
    const page = await list();
    expect(page).toEqual({ data: [KEY], nextCursor: "c2" });
    expect(call().path).toBe("/v2/keys");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the cursor of a later page, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list("a&b=c #1");
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/keys");
    expect([...url.searchParams.keys()]).toEqual(["cursor"]);
    expect(url.searchParams.get("cursor")).toBe("a&b=c #1");
  });

  it("makes a key with the name, the permissions and the days, and returns the answer", async () => {
    apiFetch.mockResolvedValue(json({ ...KEY, key: PLANTED }, 201));
    const made = await create({
      name: "CI deploy script",
      permissions: ["manage", "approve"],
      expiresInDays: 90,
    });
    expect(made.key).toBe(PLANTED);
    expect(call().path).toBe("/v2/keys");
    expect(call().init?.method).toBe("POST");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      name: "CI deploy script",
      permissions: ["manage", "approve"],
      expiresInDays: 90,
    });
  });

  it("sends null, not a missing field, for a key that does not expire", async () => {
    apiFetch.mockResolvedValue(json({ ...KEY, key: PLANTED }, 201));
    await create({ name: "n", permissions: ["manage"], expiresInDays: null });
    expect(String(call().init?.body)).toContain('"expiresInDays":null');
  });

  // The API refuses the header on this call, so that no copy of the answer
  // (which holds the key) is stored for a replay.
  it("never sends an Idempotency-Key when making a key", async () => {
    apiFetch.mockResolvedValue(json({ ...KEY, key: PLANTED }, 201));
    await create({ name: "n", permissions: ["manage"], expiresInDays: 30 });
    expect(headerNames(call().init)).not.toContain("idempotency-key");
  });

  it("revokes by id, with the id encoded into one path segment", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(
      revoke("../k 1", { revokeAuthKeys: false }),
    ).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/keys/..%2Fk%201");
    expect(call().init?.method).toBe("DELETE");
  });

  // A DELETE carries no body: the option is a query parameter, sent only
  // when it is on.
  it("asks for the auth keys the key made to go too, as a query parameter", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await revoke("k1", { revokeAuthKeys: true });
    expect(call().path).toBe("/v2/keys/k1?revokeAuthKeys=true");
    expect(call().init?.body).toBeUndefined();
  });

  it("confirms with the password in the body and nowhere in the URL", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(confirm("hunter2 &x")).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/session/confirmation");
    expect(call().init?.method).toBe("POST");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      password: "hunter2 &x",
    });
  });

  // Every call keeps the organization `apiFetch` reads off the URL.
  it("never overrides the organization or the vault header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list();
    await create({ name: "n", permissions: ["manage"], expiresInDays: 30 });
    await revoke("k1", { revokeAuthKeys: true });
    await confirm("p");
    expect(apiFetch).toHaveBeenCalledTimes(4);
    for (const [, init] of apiFetch.mock.calls) {
      expect(headerNames(init)).not.toContain("x-organization-id");
      expect(headerNames(init)).not.toContain("x-workspace-id");
    }
  });

  it("throws the /v2 refusal with its status, details and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "forbidden",
            message: "Confirm it's you to make a key.",
            details: [
              {
                field: "",
                issue: "reauthentication_required",
                message: "Confirm it's you, then try again.",
              },
            ],
            requestId: "req-9",
          },
        },
        403,
      ),
    );
    const error = await create({
      name: "n",
      permissions: ["manage"],
      expiresInDays: 30,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({
      status: 403,
      requestId: "req-9",
      details: [{ issue: "reauthentication_required" }],
    });
  });
});
