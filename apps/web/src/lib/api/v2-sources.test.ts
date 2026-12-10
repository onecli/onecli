import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { list } = await import("./v2-sources");
const { V2ApiError } = await import("./v2-client");

const SOURCE = {
  id: "src-1",
  provider: "bitwarden",
  name: "Team vault",
  status: "paired",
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
