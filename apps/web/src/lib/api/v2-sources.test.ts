import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { check, connect, disconnect, entries, get, list } =
  await import("./v2-sources");
const { V2ApiError } = await import("./v2-client");

const SOURCE = {
  id: "src-1",
  provider: "bitwarden",
  name: "Team vault",
  status: "paired",
  capabilities: { browse: false, search: true },
  usedBy: 2,
  sessionsCanList: false,
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2/vaults/{id}/sources client", () => {
  it("lists one vault's sources with GET, no query string and no body", async () => {
    apiFetch.mockResolvedValue(json({ data: [SOURCE], nextCursor: null }));
    expect(await list("vault-1")).toEqual({ data: [SOURCE], nextCursor: null });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(call().path).toBe("/v2/vaults/vault-1/sources");
    expect(call().init?.method).toBe("GET");
    expect(call().init?.body).toBeUndefined();
  });

  it("names the vault it was given, not another", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list("vault-2");
    expect(call().path).toBe("/v2/vaults/vault-2/sources");
  });

  it("keeps a vault id with a slash or a dot inside one path part", async () => {
    // A fresh answer for each call: a body is read once.
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list("../keys");
    expect(call().path).toBe("/v2/vaults/..%2Fkeys/sources");
    await list("a/b?c#d");
    expect(call(1).path).toBe("/v2/vaults/a%2Fb%3Fc%23d/sources");
  });

  it("throws the API's refusal with its status, code and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "not_found",
            message: "Vault not found.",
            details: [],
            requestId: "req-7",
          },
        },
        404,
      ),
    );
    const error = await list("vault-1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({
      status: 404,
      code: "not_found",
      requestId: "req-7",
    });
  });
});

describe("/v2/sources/{id} client", () => {
  const TOKEN = "ops_planted-service-account-token";

  it("reads one source by its id", async () => {
    apiFetch.mockResolvedValue(
      json({ ...SOURCE, live: { connected: true, problem: null } }),
    );
    await get("a/b");
    expect(call().path).toBe("/v2/sources/a%2Fb");
    expect(call().init?.method).toBe("GET");
  });

  it("connects with what was typed in the body alone", async () => {
    apiFetch.mockResolvedValue(json(SOURCE, 201));
    await connect("vault-1", {
      provider: "onepassword",
      serviceAccountToken: TOKEN,
    });
    expect(call().path).toBe("/v2/vaults/vault-1/sources");
    expect(call().init?.method).toBe("POST");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      provider: "onepassword",
      serviceAccountToken: TOKEN,
    });
    expect(call().path).not.toContain(TOKEN);
  });

  it("disconnects with DELETE and no body", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(disconnect("src-1")).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/sources/src-1");
    expect(call().init?.method).toBe("DELETE");
    expect(call().init?.body).toBeUndefined();
  });

  it("lists entries under a parent, by a search and a cursor, in the query", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await entries("src-1", { parent: "v1/i1", search: "open", cursor: "c2" });
    const url = new URL(String(call().path), "http://x");
    expect(url.pathname).toBe("/v2/sources/src-1/entries");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      parent: "v1/i1",
      search: "open",
      cursor: "c2",
    });
  });

  it("leaves out what is not given", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await entries("src-1");
    expect(call().path).toBe("/v2/sources/src-1/entries");
  });

  it("checks a reference in the body", async () => {
    apiFetch.mockResolvedValue(json({ found: true }));
    await check("src-1", "op://v/i/f");
    expect(call().path).toBe("/v2/sources/src-1/checks");
    expect(call().init?.method).toBe("POST");
    expect(JSON.parse(String(call().init?.body))).toEqual({
      ref: "op://v/i/f",
    });
  });
});
