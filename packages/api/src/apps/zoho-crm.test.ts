import { afterEach, describe, expect, it, vi } from "vitest";
import { zohoCrm } from "./zoho-crm";

const method = zohoCrm.connectionMethod;
if (method.type !== "oauth") throw new Error("expected an OAuth definition");

const callback = {
  appCredentials: { clientId: "client-1", clientSecret: "secret-1" },
  callbackParams: { code: "code-1" },
  redirectUri: "https://api.acme.example/callback",
};

/** Answers each address given here, and 500 for any other. */
const stubFetch = (answers: Record<string, () => Response>) => {
  const fetchMock = vi.fn<typeof fetch>(
    async (input) =>
      answers[String(input)]?.() ?? new Response("nope", { status: 500 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

const TOKEN = "https://accounts.zoho.com/oauth/v2/token";
// The data center comes from the token's answer, so not the default one.
const USERS = "https://www.zohoapis.eu/crm/v8/users?type=CurrentUser";
const ORG = "https://www.zohoapis.eu/crm/v8/org";
const token = () =>
  Response.json({
    access_token: "tok-1",
    api_domain: "https://www.zohoapis.eu",
  });
const users = () =>
  Response.json({
    users: [{ email: "sam@acme.example", full_name: "Sam Lee" }],
  });
const person = { username: "sam@acme.example", name: "Sam Lee" };

describe("zoho organization", () => {
  it("saves the organization beside the person", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [USERS]: users,
      [ORG]: () =>
        Response.json({ org: [{ zgid: "1001", company_name: "Acme" }] }),
    });

    const result = await method.exchangeCode(callback);

    expect(result.metadata).toEqual({
      ...person,
      workspaceId: "1001",
      workspaceName: "Acme",
    });
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toEqual({
      Authorization: "Zoho-oauthtoken tok-1",
    });
  });

  it.each([
    ["an error status", () => new Response("nope", { status: 403 })],
    ["a body that is not JSON", () => new Response("<html>")],
    [
      "a thrown fetch",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("still signs in, with no place, on %s", async (_name, answer) => {
    stubFetch({ [TOKEN]: token, [USERS]: users, [ORG]: answer });

    const result = await method.exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toEqual(person);
  });
});
