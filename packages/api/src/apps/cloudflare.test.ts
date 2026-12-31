import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudflare } from "./cloudflare";
import { CLOUDFLARE_PERMISSIONS } from "./cloudflare-grant";

// In parts, so the file holds no token-shaped literal.
const TOKEN = ["cfut", "EXAMPLEexampleEXAMPLEexample0000"].join("_");
const ID = "ed17574386854bf78a67040be0a770b0";
const API = "https://api.cloudflare.com/client/v4";

const ask = async (credentials: Record<string, unknown>) => {
  const m = cloudflare.connectionMethod;
  if (m.type !== "api_key" || !m.grant) throw new Error("shape changed");
  return m.grant.read(credentials);
};

/** As the connect stores them: the first field again as `access_token`. */
const STORED = { access_token: TOKEN, apiToken: TOKEN };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const ok = (result: unknown) =>
  json(200, { success: true, errors: [], messages: [], result });
const refused = (status: number) =>
  json(status, {
    success: false,
    errors: [
      { code: 9109, message: "Unauthorized to access requested resource" },
    ],
    messages: [],
    result: null,
  });
const verified = (status = "active", id = ID) => ok({ id, status });
const policy = (effect: string, ...names: string[]) => ({
  id: "f267e341f3dd4697bd3b9f71dd96247f",
  effect,
  permission_groups: names.map((name, i) => ({ id: `group${i}`, name })),
  resources: { "com.cloudflare.api.account.*": "*" },
});
const details = (policies: unknown, id = ID) =>
  ok({ id, name: "A token", status: "active", policies });

/** Answers the two calls in turn, and keeps what was asked. */
const answer = (...responses: (Response | Error)[]) => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error("an unexpected call");
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
};

const ALL = CLOUDFLARE_PERMISSIONS.map((p) => p.scope);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("what a Cloudflare token may do", () => {
  it("asks who the token is, then for its own details, of Cloudflare only", async () => {
    const calls = answer(verified(), details([policy("allow", "DNS Read")]));
    await ask(STORED);
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/user/tokens/verify`,
      `${API}/user/tokens/${ID}`,
    ]);
    for (const call of calls) {
      expect(call.init?.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
      expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("keeps what the groups of the allowing policies are accepted for", async () => {
    answer(verified(), details([policy("allow", "DNS Read", "Cache Purge")]));
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:dns_read",
      "cloudflare:cache_purge",
    ]);
  });

  // The dashboard's name for a write permission, should an answer carry it.
  it('reads the dashboard\'s "Edit" as the API\'s "Write"', async () => {
    answer(verified(), details([policy("allow", "DNS Edit")]));
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:dns_read",
      "cloudflare:dns_write",
    ]);
  });

  it("reads a write group as its read too, where Cloudflare accepts it", async () => {
    answer(
      verified(),
      details([
        policy("allow", "DNS Write"),
        policy("allow", "Workers KV Storage Write", "D1 Read", "Pages Write"),
      ]),
    );
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:dns_read",
      "cloudflare:dns_write",
      "cloudflare:kv_read",
      "cloudflare:kv_write",
      "cloudflare:d1_list",
      "cloudflare:d1_query",
      "cloudflare:pages_read",
    ]);
  });

  it("lets an editor of Workers deploy one and not delete it", async () => {
    answer(verified(), details([policy("allow", "Workers Editor")]));
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:workers_read",
      "cloudflare:workers_deploy",
    ]);
  });

  it("keeps everything for a token that holds every group", async () => {
    answer(
      verified(),
      details([
        policy(
          "allow",
          "DNS Write",
          "Workers Scripts Write",
          "Workers KV Storage Write",
          "D1 Write",
          "Workers R2 Storage Write",
          "Pages Write",
          "Cache Purge",
        ),
      ]),
    );
    expect(await ask(STORED)).toEqual(["cloudflare:checked", ...ALL]);
  });

  it("keeps only the mark for groups the app has no tool for", async () => {
    answer(verified(), details([policy("allow", "Stream Read")]));
    expect(await ask(STORED)).toEqual(["cloudflare:checked"]);
  });

  it("takes nothing away for a policy that denies", async () => {
    answer(
      verified(),
      details([policy("allow", "DNS Write"), policy("deny", "DNS Write")]),
    );
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:dns_read",
      "cloudflare:dns_write",
    ]);
  });

  it("gives nothing from a policy that only denies", async () => {
    answer(
      verified(),
      details([policy("allow", "Cache Purge"), policy("deny", "DNS Write")]),
    );
    expect(await ask(STORED)).toEqual([
      "cloudflare:checked",
      "cloudflare:cache_purge",
    ]);
  });

  it("reads the token from the form's field when that is all there is", async () => {
    const calls = answer(verified(), details([policy("allow", "DNS Read")]));
    expect(await ask({ apiToken: ` ${TOKEN}\n` })).toEqual([
      "cloudflare:checked",
      "cloudflare:dns_read",
    ]);
    expect(calls[0]?.init?.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
    });
  });
});

describe("when Cloudflare does not say", () => {
  it("asks nothing without a token", async () => {
    const calls = answer();
    expect(await ask({})).toBeNull();
    expect(await ask({ access_token: 7 })).toBeNull();
    expect(await ask({ access_token: "  " })).toBeNull();
    expect(calls).toEqual([]);
  });

  // An account's token, a wrong one: Cloudflare verifies a person's only.
  it.each([400, 401, 403, 404, 429, 500])(
    "is null when the token is not verified (%i)",
    async (status) => {
      const calls = answer(refused(status));
      expect(await ask(STORED)).toBeNull();
      expect(calls).toHaveLength(1);
    },
  );

  it.each(["disabled", "expired", "something new"])(
    "is null for a token that is %s",
    async (status) => {
      const calls = answer(verified(status));
      expect(await ask(STORED)).toBeNull();
      expect(calls).toHaveLength(1);
    },
  );

  // The id goes into the next address: nothing but an id is put there.
  it.each(["", "../../accounts", "abc", `${ID}/x`, `${ID}?a=1`, 12])(
    "is null for an id that is not one (%s)",
    async (id) => {
      const calls = answer(ok({ id, status: "active" }));
      expect(await ask(STORED)).toBeNull();
      expect(calls).toHaveLength(1);
    },
  );

  // A token without API Tokens Read may not read itself.
  it.each([401, 403, 404, 500])(
    "is null when the token may not read its details (%i)",
    async (status) => {
      answer(verified(), refused(status));
      expect(await ask(STORED)).toBeNull();
    },
  );

  it("is null when the details are another token's", async () => {
    answer(
      verified(),
      details(
        [policy("allow", "DNS Read")],
        "00000000000000000000000000000000",
      ),
    );
    expect(await ask(STORED)).toBeNull();
  });

  it.each([
    ["no policies", undefined],
    ["an empty list of policies", []],
    ["policies that are not a list", { effect: "allow" }],
    ["a policy that is not one", ["allow"]],
    ["a policy with another effect", [policy("audit", "DNS Read")]],
    [
      "a policy with no effect",
      [{ permission_groups: [{ name: "DNS Read" }] }],
    ],
    ["a policy with no groups", [{ effect: "allow" }]],
    [
      "a group with no name",
      [{ effect: "allow", permission_groups: [{ id: "group0" }] }],
    ],
    [
      "a group that is not one",
      [{ effect: "allow", permission_groups: ["DNS Read"] }],
    ],
  ])("is null for details with %s", async (_, policies) => {
    answer(verified(), details(policies));
    expect(await ask(STORED)).toBeNull();
  });

  it.each([
    [
      "success that is not true",
      json(200, { success: false, result: { id: ID, status: "active" } }),
    ],
    ["no result", json(200, { success: true, result: null })],
    ["a list", json(200, [])],
    ["not JSON", new Response("<html>", { status: 200 })],
  ])("is null for an answer with %s", async (_, response) => {
    answer(response);
    expect(await ask(STORED)).toBeNull();
  });

  it("is null, and does not throw, when Cloudflare does not answer in time", async () => {
    answer(new DOMException("The operation timed out.", "TimeoutError"));
    expect(await ask(STORED)).toBeNull();
    answer(
      verified(),
      new DOMException("The operation timed out.", "TimeoutError"),
    );
    expect(await ask(STORED)).toBeNull();
    answer(new TypeError("fetch failed"));
    expect(await ask(STORED)).toBeNull();
  });
});

describe("what is returned", () => {
  it("holds nothing of the token, whatever Cloudflare answers", async () => {
    const echoing = (result: unknown) => ok(result);
    const answers: Response[][] = [
      [verified(), details([policy("allow", "DNS Read", TOKEN)])],
      [verified(), details([policy("allow", TOKEN)])],
      [echoing({ id: TOKEN, status: "active" })],
      [verified(), refused(403)],
    ];
    for (const responses of answers) {
      answer(...responses);
      expect(JSON.stringify(await ask(STORED))).not.toContain(TOKEN);
    }
  });

  it("names two permissions differently, each with its own entry", () => {
    const names = CLOUDFLARE_PERMISSIONS.map((p) => p.name);
    const scopes = CLOUDFLARE_PERMISSIONS.map((p) => p.scope);
    expect(new Set(names).size).toBe(names.length);
    expect(new Set(scopes).size).toBe(scopes.length);
    // An entry with a space or a comma would be read as two.
    for (const scope of scopes)
      expect(scope).toMatch(/^cloudflare:[a-z0-9_]+$/);
  });
});
