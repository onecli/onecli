import { afterEach, describe, expect, it, vi } from "vitest";
import { sentry } from "./sentry";

const method = sentry.connectionMethod;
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

const TOKEN = "https://sentry.io/oauth/token/";
const ORGS = "https://sentry.io/api/0/organizations/";
const token = () =>
  Response.json({
    access_token: "tok-1",
    user: { id: "1", name: "Sam Lee", email: "sam@acme.example" },
  });
const person = { username: "sam@acme.example", name: "Sam Lee" };

describe("sentry organization", () => {
  it("saves the connected organization beside the person", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [ORGS]: () => Response.json([{ id: "2", name: "Acme", slug: "acme" }]),
    });

    const result = await method.exchangeCode(callback);

    expect(result.metadata).toEqual({
      ...person,
      workspaceId: "2",
      workspaceName: "Acme",
    });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({
      Authorization: "Bearer tok-1",
    });
  });

  it("saves none when several are listed", async () => {
    stubFetch({
      [TOKEN]: token,
      [ORGS]: () =>
        Response.json([
          { id: "2", name: "Acme" },
          { id: "3", name: "Side project" },
        ]),
    });

    expect((await method.exchangeCode(callback)).metadata).toEqual(person);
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
    stubFetch({ [TOKEN]: token, [ORGS]: answer });

    const result = await method.exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toEqual(person);
  });
});
