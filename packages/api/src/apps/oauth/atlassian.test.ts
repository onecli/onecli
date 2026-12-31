import { afterEach, describe, expect, it, vi } from "vitest";
import { confluence } from "../confluence";
import { jira } from "../jira";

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

const TOKEN = "https://auth.atlassian.com/oauth/token";
const PROFILE = "https://api.atlassian.com/me";
const SITES = "https://api.atlassian.com/oauth/token/accessible-resources";
const token = () => Response.json({ access_token: "tok-1" });
const profile = () =>
  Response.json({ email: "sam@acme.example", name: "Sam Lee" });
const person = { username: "sam@acme.example", name: "Sam Lee" };

describe.each([jira, confluence])("$name sites", ({ connectionMethod }) => {
  if (connectionMethod.type !== "oauth")
    throw new Error("expected an OAuth definition");
  const { exchangeCode } = connectionMethod;

  it("saves each site once, sorted by id, under one short name", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [PROFILE]: profile,
      [SITES]: () =>
        Response.json([
          { id: "site-b", name: "Acme" },
          { id: "site-a", name: "Side project" },
          { id: "site-b", name: "Acme" },
        ]),
    });

    const result = await exchangeCode(callback);

    expect(result.metadata).toEqual({
      ...person,
      siteIds: ["site-a", "site-b"],
      workspaceName: "Side project and 1 more",
    });
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toEqual({
      Authorization: "Bearer tok-1",
    });
  });

  it.each([
    ["an empty list", () => Response.json([])],
    ["an error status", () => new Response("nope", { status: 403 })],
    ["a body that is not JSON", () => new Response("<html>")],
    [
      "a thrown fetch",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("still signs in, with no place, on %s", async (_name, answer) => {
    stubFetch({ [TOKEN]: token, [PROFILE]: profile, [SITES]: answer });

    const result = await exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toEqual(person);
  });
});
