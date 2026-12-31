import { afterEach, describe, expect, it, vi } from "vitest";
import { onyx } from "./onyx";
import {
  ONYX_GRANT_CHECKED,
  ONYX_PERMISSIONS,
  onyxGrantOf,
  readOnyxGrant,
} from "./onyx-grant";

const KEY = "on_test_key_not_real_0123456789";

const json = (status: number, body: unknown = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  json: () => Promise.resolve(body),
});

/** Onyx's documented answer: the permissions, and no group managed. */
const answer = (permissions: unknown, manager: unknown = false) =>
  json(200, {
    permissions,
    is_manager: manager,
    managed_group_ids: [],
  });

const stub = (response: unknown) => {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

const EVERYTHING = [
  ONYX_GRANT_CHECKED,
  "onyx:basic",
  "onyx:read:search",
  "onyx:read:chat",
  "onyx:write:chat",
  "onyx:read:connectors",
  "onyx:manage:connectors",
  "onyx:add:agents",
];

afterEach(() => vi.unstubAllGlobals());

describe("the app's connection method", () => {
  it("asks Onyx, and describes what a key can lack", () => {
    const method = onyx.connectionMethod;
    if (method.type !== "api_key") throw new Error("onyx takes a key");
    expect(method.grant?.read).toBe(readOnyxGrant);
    expect(method.grant?.checked).toBe(ONYX_GRANT_CHECKED);
    expect(method.grant?.permissions).toBe(ONYX_PERMISSIONS);
  });

  it("gives no two permissions the same name or scope", () => {
    const names = ONYX_PERMISSIONS.map((p) => p.name);
    const scopes = ONYX_PERMISSIONS.map((p) => p.scope);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(scopes).size).toBe(scopes.length);
  });
});

describe("asking Onyx what a key may do", () => {
  it("asks Onyx Cloud's /me/permissions with the key, bounded in time", async () => {
    const fetchMock = stub(answer(["basic"]));
    await readOnyxGrant({ access_token: KEY, apiKey: KEY });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://cloud.onyx.app/api/me/permissions");
    expect(init.headers).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.method).toBeUndefined();
  });

  it("reads the key from either stored field, trimmed", async () => {
    const fetchMock = stub(answer(["basic"]));
    await readOnyxGrant({ access_token: ` ${KEY}\n` });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({ Authorization: `Bearer ${KEY}` });
  });

  it("keeps the permissions the app has tools for, and that it asked", async () => {
    stub(
      answer(["basic", "read:search", "read:chat", "write:chat", "add:agents"]),
    );
    expect(await readOnyxGrant({ apiKey: KEY })).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:basic",
      "onyx:read:search",
      "onyx:read:chat",
      "onyx:write:chat",
      "onyx:add:agents",
    ]);
  });

  it("the documented example: connectors managed, so read too", async () => {
    stub(
      answer(["basic", "manage:connectors", "read:chat", "read:connectors"]),
    );
    expect(await readOnyxGrant({ apiKey: KEY })).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:basic",
      "onyx:read:search",
      "onyx:read:chat",
      "onyx:write:chat",
      "onyx:read:connectors",
      "onyx:manage:connectors",
    ]);
  });

  it("an admin key holds everything: admin passes every check", async () => {
    stub(answer(["admin"]));
    expect(await readOnyxGrant({ apiKey: KEY })).toEqual(EVERYTHING);
  });

  it("a limited token holds only its scopes", async () => {
    stub(answer(["read:search"]));
    expect(await readOnyxGrant({ apiKey: KEY })).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:read:search",
    ]);
  });

  it("drops permissions the app has no tool for", async () => {
    stub(answer(["basic", "manage:llms", "read:query_history", "x y,z"]));
    const grant = await readOnyxGrant({ apiKey: KEY });
    expect(grant).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:basic",
      "onyx:read:search",
      "onyx:read:chat",
      "onyx:write:chat",
    ]);
  });

  it("says nothing of a Group Manager: their groups open calls the list does not show", async () => {
    stub(answer(["basic"], true));
    expect(await readOnyxGrant({ apiKey: KEY })).toBeNull();
  });

  it.each([401, 403, 404, 429, 500, 503])(
    "says nothing when Onyx answers %i",
    async (status) => {
      stub(json(status, { error_code: "INSUFFICIENT_PERMISSIONS" }));
      expect(await readOnyxGrant({ apiKey: KEY })).toBeNull();
    },
  );

  it.each([
    ["no body", null],
    ["a list", ["basic"]],
    ["a string", "basic"],
    ["no permissions", { is_manager: false, managed_group_ids: [] }],
    [
      "permissions that are not a list",
      { permissions: "basic", is_manager: false },
    ],
    [
      "permissions that are not all strings",
      { permissions: ["basic", 1], is_manager: false },
    ],
    ["an empty list", { permissions: [], is_manager: false }],
    ["no word on managing", { permissions: ["basic"] }],
    [
      "managing that is not yes or no",
      { permissions: ["basic"], is_manager: "false" },
    ],
  ])("says nothing of a malformed answer: %s", async (_name, body) => {
    stub(json(200, body));
    expect(await readOnyxGrant({ apiKey: KEY })).toBeNull();
  });

  it("says nothing when the answer is not JSON", async () => {
    stub({
      status: 200,
      ok: true,
      json: () => Promise.reject(new SyntaxError("Unexpected token <")),
    });
    expect(await readOnyxGrant({ apiKey: KEY })).toBeNull();
  });

  it("says nothing on a timeout or a network failure, and never throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")),
    );
    await expect(readOnyxGrant({ apiKey: KEY })).resolves.toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError(KEY)));
    await expect(readOnyxGrant({ apiKey: KEY })).resolves.toBeNull();
  });

  it("asks nothing without a key", async () => {
    const fetchMock = stub(answer(["admin"]));
    expect(await readOnyxGrant({})).toBeNull();
    expect(await readOnyxGrant({ apiKey: "  " })).toBeNull();
    expect(await readOnyxGrant({ apiKey: 7 })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns nothing of the key, whatever Onyx echoes", async () => {
    stub(answer(["basic", KEY, `read:${KEY}`]));
    const grant = await readOnyxGrant({ apiKey: KEY, access_token: KEY });
    expect(JSON.stringify(grant)).not.toContain(KEY);
  });
});

describe("what a grant keeps", () => {
  it("what a permission brings with it, in Onyx's words", () => {
    expect(onyxGrantOf(["write:chat"])).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:read:chat",
      "onyx:write:chat",
    ]);
    expect(onyxGrantOf(["manage:connectors"])).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:read:connectors",
      "onyx:manage:connectors",
    ]);
    expect(onyxGrantOf(["read:chat"])).toEqual([
      ONYX_GRANT_CHECKED,
      "onyx:read:chat",
    ]);
  });

  it("every described permission is one an admin key holds", () => {
    const admin = onyxGrantOf(["admin"]);
    for (const { scope } of ONYX_PERMISSIONS) expect(admin).toContain(scope);
  });
});
