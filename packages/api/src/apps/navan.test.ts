import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanNavanValue, navan, parseNavanRegion } from "./navan";
import {
  ALLOWED_TOKEN_URLS,
  ClientCredentialsExchangeError,
  exchangeClientCredentials,
} from "./oauth/client-credentials";

const method = navan.connectionMethod;
if (method.type !== "credentials_import") {
  throw new Error("navan must be a credentials_import app");
}
const { exchangeCredentials } = method;

const US_TOKEN = "https://app.navan.com/ta-auth/oauth/token";
const EU_TOKEN = "https://app-fra.navan.com/ta-auth/oauth/token";

const tokenResponse = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: "",
  json: async () => body,
  text: async () => JSON.stringify(body),
});

// The shape Navan actually returned for a live test credential (token redacted).
const NAVAN_OK = {
  access_token: "tok",
  token_type: "bearer",
  expires_in: 43199,
  scope: "bookings:read liquid:read liquid:write",
  company_uuid: "00000000-0000-4000-8000-000000000001",
  allowed_ips: null,
};

const stubFetch = (body: unknown = NAVAN_OK, status = 200) => {
  const fetchMock = vi.fn().mockResolvedValue(tokenResponse(body, status));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

// A Navan-shaped Secret Key (32 hex) and Client ID (a UUID). Both are
// plainly made up: they only have to match the two shapes.
const NAVAN_KEY = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NAVAN_ID = "00000000-0000-4000-8000-000000000000";
// A second made-up Client ID, with letters: the upper-case row needs them.
const NAVAN_ID_WITH_LETTERS = "abcdefab-0000-4000-8000-000000000000";

describe("parseNavanRegion", () => {
  it("defaults to us and normalizes case and whitespace", () => {
    expect(parseNavanRegion(undefined)).toBe("us");
    expect(parseNavanRegion("")).toBe("us");
    expect(parseNavanRegion("  EU \n")).toBe("eu");
  });

  // A prototype key must not pass as a region (`in` would accept it).
  it.each(["apac", "toString", "__proto__", "https://evil.example"])(
    "rejects %s",
    (raw) => {
      expect(() => parseNavanRegion(raw)).toThrow(/Region must be/);
    },
  );
});

describe("cleanNavanValue", () => {
  const UUID =
    /(?<![0-9a-f-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f-])/gi;
  const HEX32 = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi;
  const KEY = NAVAN_KEY;
  const ID = NAVAN_ID;

  it.each([
    [KEY, KEY],
    [`Secret Key: ${KEY}`, KEY],
    [`secret key:${KEY}`, KEY],
    [`"${KEY}"`, KEY],
    [`\u200B${KEY}\uFEFF\n`, KEY],
    [`Secret Key\n\u{1F517} ${KEY}   Copy key`, KEY],
  ])("secret %j -> key", (raw, expected) => {
    expect(cleanNavanValue(raw, HEX32)).toBe(expected);
  });

  it.each([
    [ID, ID],
    [`Client ID: ${ID}`, ID],
    [
      `Client ID:\n${NAVAN_ID_WITH_LETTERS.toUpperCase()}`,
      NAVAN_ID_WITH_LETTERS.toUpperCase(),
    ],
  ])("client id %j -> id", (raw, expected) => {
    expect(cleanNavanValue(raw, UUID)).toBe(expected);
  });

  it("does not cut a 32-hex run out of a longer value", () => {
    const long = `${KEY}abcd`;
    expect(cleanNavanValue(`Secret Key: ${long}`, HEX32)).toBe(long);
  });

  it("falls back to label and quote stripping for an unexpected format", () => {
    expect(cleanNavanValue("Secret Key: 'new-format-secret'", HEX32)).toBe(
      "new-format-secret",
    );
  });

  it("leaves input with two candidate keys for Navan to judge", () => {
    const other = "0".repeat(32);
    expect(cleanNavanValue(`${KEY} ${other}`, HEX32)).toBe(`${KEY} ${other}`);
  });

  it("returns empty for missing or invisible-only input", () => {
    expect(cleanNavanValue(undefined, HEX32)).toBe("");
    expect(cleanNavanValue("  \u200B ", HEX32)).toBe("");
  });

  it("stays fast on a long run of quotes", () => {
    const start = performance.now();
    expect(cleanNavanValue(`${'"'.repeat(200_000)}x`, HEX32)).toBe("x");
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("navan exchangeCredentials", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("US: posts to the US token host with Basic auth and stores no region header", async () => {
    const fetchMock = stubFetch();
    const result = await exchangeCredentials({
      clientId: " id ",
      clientSecret: "secret\n",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(US_TOKEN);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("id:secret").toString("base64")}`,
    );
    // Navan narrows the token to an explicit `scope` param, so none is sent.
    expect(init.body).toBe("grant_type=client_credentials");

    expect(result.credentials).toMatchObject({
      type: "client_credentials",
      access_token: "tok",
      client_id: "id",
      client_secret: "secret",
      token_url: US_TOKEN,
    });
    expect(result.credentials).not.toHaveProperty("ta_region");
    // The checked mark first: Navan's token answer listed the scopes.
    expect(result.scopes).toEqual([
      "navan:checked",
      "bookings:read",
      "liquid:read",
      "liquid:write",
    ]);
    expect(result.metadata).toEqual({
      name: "Navan (US)",
      companyUuid: NAVAN_OK.company_uuid,
      tags: ["US"],
    });
  });

  it("EU: posts to the EU token host and stores ta_region for the gateway header", async () => {
    const fetchMock = stubFetch();
    const result = await exchangeCredentials({
      clientId: "id",
      clientSecret: "secret",
      region: "eu",
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(EU_TOKEN);
    expect(result.credentials).toMatchObject({
      token_url: EU_TOKEN,
      ta_region: "EU",
    });
    expect(result.metadata).toMatchObject({ name: "Navan (EU)" });
  });

  it("rejects an unknown region before any network call", async () => {
    const fetchMock = stubFetch();
    await expect(
      exchangeCredentials({ clientId: "id", clientSecret: "s", region: "xx" }),
    ).rejects.toThrow(/Region must be/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires both client id and secret", async () => {
    const fetchMock = stubFetch();
    await expect(
      exchangeCredentials({ clientId: "id", clientSecret: "  " }),
    ).rejects.toThrow(/required/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces Navan's rejection of bad credentials", async () => {
    stubFetch({ error: "invalid_client" }, 401);
    await expect(
      exchangeCredentials({ clientId: "id", clientSecret: "bad" }),
    ).rejects.toThrow(
      /Navan rejected this Client ID \/ Secret Key for the US region.*\(Token exchange failed \(401\): invalid_client\)/,
    );
  });

  it("strips the labels Navan's admin page copies along with the values", async () => {
    const fetchMock = stubFetch();
    await exchangeCredentials({
      clientId: `Client ID:\n${NAVAN_ID}`,
      clientSecret: `Secret Key: ${NAVAN_KEY}  Copy key`,
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(`${NAVAN_ID}:${NAVAN_KEY}`).toString("base64")}`,
    );
  });

  it("passes a non-auth token failure through unchanged", async () => {
    // A Navan outage is not the user's credentials: keep the status visible.
    stubFetch({ error: "server_error" }, 503);
    await expect(
      exchangeCredentials({ clientId: "id", clientSecret: "s" }),
    ).rejects.toThrow(/Token exchange failed \(503\)/);
  });

  it("fails a credential that was created with no scopes", async () => {
    stubFetch({ ...NAVAN_OK, scope: "" });
    await expect(
      exchangeCredentials({ clientId: "id", clientSecret: "s" }),
    ).rejects.toThrow(/no scopes/);
  });

  it("omits companyUuid when Navan does not return one", async () => {
    stubFetch({ ...NAVAN_OK, company_uuid: undefined });
    const result = await exchangeCredentials({
      clientId: "id",
      clientSecret: "s",
    });
    expect(result.metadata).toEqual({ name: "Navan (US)", tags: ["US"] });
  });
});

describe("navan, asked what a credential may do", () => {
  afterEach(() => vi.unstubAllGlobals());

  const readGrant = (credentials: Record<string, unknown>) => {
    if (!method.grant) throw new Error("navan must have a grant");
    return method.grant.read(credentials);
  };
  // As `exchangeCredentials` stores them.
  const STORED = {
    type: "client_credentials",
    access_token: "old-token",
    expires_at: 1,
    client_id: NAVAN_ID,
    client_secret: NAVAN_KEY,
    token_url: US_TOKEN,
  };

  it("is the app's checked mark", () => {
    expect(method.grant?.checked).toBe("navan:checked");
  });

  it("asks the stored region's token host again and answers the scopes", async () => {
    const fetchMock = stubFetch({
      ...NAVAN_OK,
      access_token: "fresh-token",
      scope: "bookings:read liquid:read",
    });
    const grant = await readGrant(STORED);
    expect(grant).toEqual(["navan:checked", "bookings:read", "liquid:read"]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(US_TOKEN);
    expect(init.method).toBe("POST");
    expect(init.body).toBe("grant_type=client_credentials");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(`${NAVAN_ID}:${NAVAN_KEY}`).toString("base64")}`,
    );
    // Neither the secret nor either token is in what it answers.
    const answered = JSON.stringify(grant);
    for (const secret of [NAVAN_KEY, NAVAN_ID, "old-token", "fresh-token"])
      expect(answered).not.toContain(secret);
  });

  it("answers Expense: Write when Navan lists it", async () => {
    stubFetch();
    expect(await readGrant({ ...STORED, token_url: EU_TOKEN })).toEqual([
      "navan:checked",
      "bookings:read",
      "liquid:read",
      "liquid:write",
    ]);
  });

  it("asks the EU host for an EU credential", async () => {
    const fetchMock = stubFetch();
    await readGrant({ ...STORED, token_url: EU_TOKEN, ta_region: "EU" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(EU_TOKEN);
  });

  // The stored address is compared with Navan's two, never called.
  it.each([
    "https://evil.example/ta-auth/oauth/token",
    "https://app.navan.com.evil.example/ta-auth/oauth/token",
    "https://cloud.mongodb.com/api/oauth/token",
    undefined,
    7,
  ])("asks nothing of a token address that is not Navan's: %s", async (url) => {
    const fetchMock = stubFetch();
    expect(await readGrant({ ...STORED, token_url: url })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks nothing without a client id and secret", async () => {
    const fetchMock = stubFetch();
    expect(await readGrant({ token_url: US_TOKEN })).toBeNull();
    expect(await readGrant({ ...STORED, client_secret: 5 })).toBeNull();
    expect(await readGrant({ ...STORED, client_id: undefined })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 429, 500, 503])(
    "answers nothing on %s",
    async (status) => {
      stubFetch({ error: "invalid_client" }, status);
      expect(await readGrant(STORED)).toBeNull();
    },
  );

  it("answers nothing when Navan names no scope, or not as words", async () => {
    for (const body of [
      { ...NAVAN_OK, scope: "" },
      { ...NAVAN_OK, scope: "   " },
      { ...NAVAN_OK, scope: undefined },
      { ...NAVAN_OK, scope: ["liquid:write"] },
      { access_token: "tok" },
      null,
      "liquid:write",
      [],
    ]) {
      stubFetch(body);
      expect(await readGrant(STORED)).toBeNull();
    }
  });

  it("answers nothing on a timeout, an unreachable Navan, or a body that is not JSON", async () => {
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
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token <");
        },
      }),
    );
    expect(await readGrant(STORED)).toBeNull();
  });
});

describe("exchangeClientCredentials token URL allowlist", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lists both Navan token hosts and Atlas", () => {
    expect(ALLOWED_TOKEN_URLS).toEqual(
      expect.arrayContaining([
        US_TOKEN,
        EU_TOKEN,
        "https://cloud.mongodb.com/api/oauth/token",
      ]),
    );
  });

  // The stored token_url is where the gateway later POSTs the client secret.
  it.each([
    "https://evil.example/token",
    "http://app.navan.com/ta-auth/oauth/token",
    "https://app.navan.com/ta-auth/oauth/token?x=1",
    "https://app.navan.com.evil.example/ta-auth/oauth/token",
  ])("refuses %s without sending the secret", async (tokenUrl) => {
    const fetchMock = stubFetch();
    await expect(
      exchangeClientCredentials({
        tokenUrl,
        clientId: "id",
        clientSecret: "s",
      }),
    ).rejects.toThrow(/not an allowed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the raw token response for provider metadata", async () => {
    stubFetch();
    const result = await exchangeClientCredentials({
      tokenUrl: US_TOKEN,
      clientId: "id",
      clientSecret: "s",
    });
    expect(result.tokenResponse.company_uuid).toBe(NAVAN_OK.company_uuid);
  });

  it("reports a non-2xx token response with its status and OAuth reason", async () => {
    stubFetch(
      { error: "invalid_client", error_description: "Bad client" },
      401,
    );
    const failing = exchangeClientCredentials({
      tokenUrl: US_TOKEN,
      clientId: "id",
      clientSecret: "bad",
    });
    await expect(failing).rejects.toBeInstanceOf(
      ClientCredentialsExchangeError,
    );
    await expect(failing).rejects.toMatchObject({
      status: 401,
      message: "Token exchange failed (401): Bad client",
    });
  });

  it("never reflects a non-JSON upstream body into the error", async () => {
    // The message reaches the connect form: an HTML error page from a proxy
    // must not come back verbatim.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        statusText: "Bad Gateway",
        json: async () => {
          throw new SyntaxError("not json");
        },
      }),
    );
    await expect(
      exchangeClientCredentials({
        tokenUrl: US_TOKEN,
        clientId: "id",
        clientSecret: "s",
      }),
    ).rejects.toThrow("Token exchange failed (502): Bad Gateway");
  });
});
