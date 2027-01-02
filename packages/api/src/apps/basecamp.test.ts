import { afterEach, describe, expect, it, vi } from "vitest";
import { BASECAMP_USER_AGENT, basecamp } from "./basecamp";

const method = basecamp.connectionMethod;
if (method.type !== "oauth") throw new Error("expected an OAuth definition");

const callback = {
  appCredentials: { clientId: "client-1", clientSecret: "secret-1" },
  callbackParams: { code: "code-1" },
  redirectUri: "https://api.acme.example/callback",
};

const TOKEN = "https://launchpad.37signals.com/authorization/token";
const WHO = "https://launchpad.37signals.com/authorization.json";

const stubFetch = (answers: Record<string, () => Response>) => {
  const fetchMock = vi.fn<typeof fetch>(
    async (input) =>
      answers[String(input)]?.() ?? new Response("nope", { status: 500 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

const token = () =>
  Response.json({
    access_token: "tok-1",
    refresh_token: "ref-1",
    expires_in: 1209600,
    token_type: "Bearer",
  });

describe("basecamp authorize URL", () => {
  it("uses the current Launchpad parameters and no legacy type", async () => {
    const url = new URL(
      await method.buildAuthUrl({
        appCredentials: callback.appCredentials,
        redirectUri: callback.redirectUri,
        scopes: [],
        state: "state-1",
      }),
    );

    expect(url.origin + url.pathname).toBe(
      "https://launchpad.37signals.com/authorization/new",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(callback.redirectUri);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("type")).toBeNull();
    expect(url.searchParams.get("scope")).toBeNull();
  });
});

describe("basecamp token exchange", () => {
  it("sends grant_type and the User-Agent, and keeps the Basecamp accounts", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [WHO]: () =>
        Response.json({
          identity: {
            first_name: "Jason",
            last_name: "Fried",
            email_address: "jason@example.com",
          },
          accounts: [
            {
              product: "bc3",
              id: 99999999,
              name: "Honcho Design",
              href: "https://3.basecampapi.com/99999999",
            },
            {
              product: "bcx",
              id: 1,
              name: "Old",
              href: "https://basecamp.com/1",
            },
          ],
        }),
    });

    const result = await method.exchangeCode(callback);

    const tokenCall = fetchMock.mock.calls[0];
    const tokenInit = tokenCall?.[1];
    const body = new URLSearchParams(String(tokenInit?.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("redirect_uri")).toBe(callback.redirectUri);
    expect(body.get("code")).toBe("code-1");
    expect(body.get("type")).toBeNull();
    expect(new Headers(tokenInit?.headers).get("user-agent")).toBe(
      BASECAMP_USER_AGENT,
    );
    expect(tokenInit?.redirect).toBe("error");
    expect(tokenInit?.signal).toBeInstanceOf(AbortSignal);
    const probeInit = fetchMock.mock.calls[1]?.[1];
    expect(new Headers(probeInit?.headers).get("user-agent")).toBe(
      BASECAMP_USER_AGENT,
    );
    expect(probeInit?.redirect).toBe("error");
    expect(result.credentials).toMatchObject({
      access_token: "tok-1",
      refresh_token: "ref-1",
      user_agent: BASECAMP_USER_AGENT,
    });
    expect(result.credentials).not.toHaveProperty("redirect_uri");
    expect(result.scopes).toEqual([]);
    expect(result.metadata).toEqual({
      username: "jason@example.com",
      name: "Jason Fried",
      accounts: [
        {
          id: "99999999",
          name: "Honcho Design",
          href: "https://3.basecampapi.com/99999999",
        },
      ],
    });
  });

  it("still signs in when the account probe fails", async () => {
    stubFetch({
      [TOKEN]: token,
      [WHO]: () => new Response("nope", { status: 500 }),
    });

    const result = await method.exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toBeUndefined();
  });

  it("rejects non-success and malformed token responses", async () => {
    const rejected = stubFetch({
      [TOKEN]: () => new Response("{}", { status: 500 }),
    });
    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "Basecamp token exchange failed: 500",
    );
    expect(rejected.mock.calls[0]?.[1]?.redirect).toBe("error");

    stubFetch({
      [TOKEN]: () => new Response("invalid JSON", { status: 200 }),
    });
    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "Invalid Basecamp token response",
    );
  });
});
