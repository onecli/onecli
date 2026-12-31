import { afterEach, describe, expect, it, vi } from "vitest";
import { resend } from "./resend";

const method = resend.connectionMethod;
if (method.type !== "api_key") throw new Error("resend must be an api_key app");
const readGrant = (credentials: Record<string, unknown>) => {
  if (!method.grant) throw new Error("resend must have a grant");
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

// Plainly made up: it only has to look like a Resend key.
const KEY = "re_aaaaaaaa_aaaaaaaaaaaaaaaaaaaaaaaa";
// As the connect handler stores a key: the first field again as
// `access_token`.
const STORED = { access_token: KEY, apiKey: KEY };

// Resend's error reference: `restricted_api_key`, status 401, "This API key
// is restricted to only send emails."
const RESTRICTED = {
  statusCode: 401,
  name: "restricted_api_key",
  message: "This API key is restricted to only send emails.",
};

afterEach(() => vi.unstubAllGlobals());

describe("resend, asked what a key may do", () => {
  it("is the app's checked mark", () => {
    expect(method.grant?.checked).toBe("resend:checked");
  });

  it("asks Resend for the domains, as a Bearer, with a time limit", async () => {
    const fetchMock = answers(200, { object: "list", data: [] });
    await readGrant(STORED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.resend.com/domains?limit=1",
      {
        headers: { Authorization: `Bearer ${KEY}`, "User-Agent": "onecli" },
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("a key that lists domains has Full access", async () => {
    answers(200, {
      object: "list",
      has_more: false,
      data: [{ id: "d1", name: "acme.com" }],
    });
    expect(await readGrant(STORED)).toEqual([
      "resend:checked",
      "resend:full_access",
    ]);
    // An account with no domain yet answers an empty list.
    answers(200, { object: "list", data: [] });
    expect(await readGrant(STORED)).toEqual([
      "resend:checked",
      "resend:full_access",
    ]);
  });

  it("a key refused as restricted only sends", async () => {
    answers(401, RESTRICTED);
    expect(await readGrant(STORED)).toEqual(["resend:checked"]);
  });

  // The same name with another status is a key that is not active.
  it("says nothing of a key that is not active (403 under the same name)", async () => {
    answers(403, { ...RESTRICTED, statusCode: 403 });
    expect(await readGrant(STORED)).toBeNull();
  });

  it.each([
    [401, { statusCode: 401, name: "missing_api_key" }],
    [401, { statusCode: 401, name: "validation_error" }],
    [401, {}],
    [401, null],
    [401, "restricted_api_key"],
    [400, { statusCode: 400, name: "validation_error" }],
    [403, { name: "invalid_scope" }],
    [422, { name: "missing_required_field" }],
    [429, { name: "rate_limit_exceeded" }],
    [500, { name: "internal_server_error" }],
    [204, null],
  ])("says nothing on %s %j", async (status, body) => {
    answers(status, body);
    expect(await readGrant(STORED)).toBeNull();
  });

  it("says nothing of a 200 that is not a list of domains", async () => {
    for (const body of [null, {}, { data: "x" }, [], "ok"]) {
      answers(200, body);
      expect(await readGrant(STORED)).toBeNull();
    }
  });

  it("says nothing on a timeout, an unreachable Resend, or a body that is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")),
    );
    expect(await readGrant(STORED)).toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await readGrant(STORED)).toBeNull();
    for (const status of [200, 401]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          status,
          ok: status === 200,
          json: () => Promise.reject(new SyntaxError("Unexpected token <")),
        }),
      );
      expect(await readGrant(STORED)).toBeNull();
    }
  });

  it("asks nothing without a key", async () => {
    const fetchMock = answers(200, { data: [] });
    expect(await readGrant({})).toBeNull();
    expect(await readGrant({ access_token: "" })).toBeNull();
    expect(await readGrant({ access_token: 7 })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("puts nothing of the key in what it answers", async () => {
    for (const [status, body] of [
      [200, { data: [{ name: KEY }] }],
      [401, { ...RESTRICTED, message: KEY }],
      [500, { message: KEY }],
    ] as const) {
      answers(status, body);
      expect(JSON.stringify(await readGrant(STORED))).not.toContain(KEY);
    }
  });
});

// The same call names the key and says what it may do, so a connect asks
// Resend once.
describe("resend at connect", () => {
  const connect = (fields: Record<string, string>) => {
    if (!method.resolveConnect)
      throw new Error("resend must expose resolveConnect");
    return method.resolveConnect(fields);
  };

  it("names a Full access key after its first domain, from one call", async () => {
    const fetchMock = answers(200, {
      object: "list",
      data: [{ id: "d-1", name: "acme.com" }],
    });
    expect(await connect({ apiKey: ` ${KEY}\n` })).toEqual({
      metadata: { name: "acme.com", username: "acme.com" },
      grant: ["resend:checked", "resend:full_access"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: `Bearer ${KEY}` },
    });
  });

  it("reads a key that only sends, with no name to give it", async () => {
    const fetchMock = answers(401, RESTRICTED);
    expect(await connect({ apiKey: KEY })).toEqual({
      metadata: null,
      grant: ["resend:checked"],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never refuses a key when Resend does not answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await connect({ apiKey: KEY })).toEqual({
      metadata: null,
      grant: null,
    });
  });
});
