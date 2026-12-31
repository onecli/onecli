import { afterEach, describe, expect, it, vi } from "vitest";
import { pagerduty } from "./pagerduty";

const method = pagerduty.connectionMethod;
if (method.type !== "api_key")
  throw new Error("pagerduty must be an api_key app");
const readGrant = (credentials: Record<string, unknown>) => {
  if (!method.grant) throw new Error("pagerduty must have a grant");
  return method.grant.read(credentials);
};

const json = (status: number, body: unknown = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  json: () => Promise.resolve(body),
});

const answers = (status: number, body?: unknown) => {
  const fetchMock = vi.fn().mockResolvedValue(json(status, body));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

// Plainly made up: 20 characters, as PagerDuty's keys are.
const KEY = "aaaaaaaaaaaaaaaaaaaa";
// As the connect handler stores a key: the first field again as
// `access_token`, beside the form's fields.
const STORED = { access_token: KEY, apiKey: KEY, region: "us" };

const me = (role: unknown) => ({
  user: { id: "PABC123", name: "Dana Cohen", email: "sam@acme.com", role },
});

afterEach(() => vi.unstubAllGlobals());

describe("pagerduty, asked what a key may do", () => {
  it("is the app's checked mark", () => {
    expect(method.grant?.checked).toBe("pagerduty:checked");
  });

  it.each([
    ["us", "https://api.pagerduty.com/users/me"],
    ["eu", "https://api.eu.pagerduty.com/users/me"],
    [" EU ", "https://api.eu.pagerduty.com/users/me"],
  ])(
    "asks /users/me on the %s region with the Token scheme",
    async (region, url) => {
      const fetchMock = answers(200, me("user"));
      await readGrant({ ...STORED, region });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(url, {
        headers: {
          Authorization: `Token token=${KEY}`,
          Accept: "application/vnd.pagerduty+json;version=2",
        },
        redirect: "error",
        signal: expect.any(AbortSignal),
      });
    },
  );

  // Full Stakeholder and Limited Stakeholder: fixed roles that "cannot make
  // modifications".
  it.each(["read_only_user", "read_only_limited_user"])(
    "a %s changes nothing",
    async (role) => {
      answers(200, me(role));
      expect(await readGrant(STORED)).toEqual(["pagerduty:checked"]);
    },
  );

  // An Observer responds to an incident assigned to it, and a team role can
  // give it and a Restricted Access user more: neither is view-only.
  it.each([
    "admin",
    "owner",
    "user",
    "limited_user",
    "observer",
    "restricted_access",
  ])("a %s keeps the writes", async (role) => {
    answers(200, me(role));
    expect(await readGrant(STORED)).toEqual([
      "pagerduty:checked",
      "pagerduty:write",
    ]);
  });

  // An account (General Access) key has no user. Whether it is read-only
  // is not said anywhere it can be read.
  it("says nothing of an account key (400)", async () => {
    answers(400, { error: { message: "Invalid Input Provided", code: 2001 } });
    expect(await readGrant(STORED)).toBeNull();
  });

  it.each([401, 403, 404, 429, 500, 503])(
    "says nothing on %s",
    async (status) => {
      answers(status, me("read_only_user"));
      expect(await readGrant(STORED)).toBeNull();
    },
  );

  it("says nothing of a role PagerDuty's reference does not list, or of no role", async () => {
    for (const body of [
      me("team_responder"),
      me("READ_ONLY_USER"),
      me(""),
      me(undefined),
      me(3),
      me(["read_only_user"]),
      { user: null },
      { role: "read_only_user" },
      {},
      null,
      "read_only_user",
    ]) {
      answers(200, body);
      expect(await readGrant(STORED)).toBeNull();
    }
  });

  it("says nothing on a timeout, an unreachable PagerDuty, or a body that is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")),
    );
    expect(await readGrant(STORED)).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await readGrant(STORED)).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: () => Promise.reject(new SyntaxError("Unexpected token <")),
      }),
    );
    expect(await readGrant(STORED)).toBeNull();
  });

  // The region picks one of PagerDuty's two hosts and is never an address.
  it("asks nothing without a key or a known region", async () => {
    const fetchMock = answers(200, me("user"));
    expect(await readGrant({ region: "us" })).toBeNull();
    expect(await readGrant({ access_token: "", region: "us" })).toBeNull();
    expect(await readGrant({ access_token: KEY })).toBeNull();
    for (const region of ["apac", "evil.example", "__proto__", 5])
      expect(await readGrant({ access_token: KEY, region })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("puts nothing of the key or the person in what it answers", async () => {
    for (const role of ["read_only_user", "user"]) {
      answers(200, me(role));
      const answered = JSON.stringify(await readGrant(STORED));
      for (const secret of [KEY, "Dana Cohen", "sam@acme.com", "PABC123"])
        expect(answered).not.toContain(secret);
    }
  });
});

// The same call names the key's user and gives the role, so a connect asks
// PagerDuty once.
describe("pagerduty at connect", () => {
  const connect = (fields: Record<string, string>) => {
    if (!method.resolveConnect)
      throw new Error("pagerduty must expose resolveConnect");
    return method.resolveConnect(fields);
  };

  it("names a user's key and reads its role, from one call", async () => {
    const fetchMock = answers(200, me("read_only_user"));
    expect(await connect({ apiKey: ` ${KEY}\n`, region: "eu" })).toEqual({
      metadata: {
        tags: ["EU"],
        name: "Dana Cohen",
        email: "sam@acme.com",
        username: "sam@acme.com",
      },
      grant: ["pagerduty:checked"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.eu.pagerduty.com/users/me",
    );
  });

  it("accepts an account key and concludes nothing of it", async () => {
    const fetchMock = answers(400);
    expect(await connect({ apiKey: KEY, region: "us" })).toEqual({
      metadata: { tags: ["US"] },
      grant: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a key PagerDuty rejects", async () => {
    answers(401);
    await expect(connect({ apiKey: KEY, region: "us" })).rejects.toThrow(
      /PagerDuty rejected this API key in the US region/,
    );
  });

  it("never refuses a key when PagerDuty does not answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await connect({ apiKey: KEY, region: "us" })).toEqual({
      metadata: { tags: ["US"] },
      grant: null,
    });
  });
});
