import { afterEach, describe, expect, it, vi } from "vitest";
import { linear } from "./linear";

const method = linear.connectionMethod;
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

const TOKEN = "https://api.linear.app/oauth/token";
const GRAPHQL = "https://api.linear.app/graphql";
const token = () => Response.json({ access_token: "tok-1", scope: "read" });

describe("linear authorize URL", () => {
  const prompt = async (chooseAccount?: boolean) =>
    new URL(
      await method.buildAuthUrl({
        appCredentials: callback.appCredentials,
        redirectUri: callback.redirectUri,
        scopes: ["read"],
        state: "state-1",
        chooseAccount,
      }),
    ).searchParams.get("prompt");

  it("shows the consent screen when one more account is added", async () => {
    expect(await prompt(true)).toBe("consent");
  });

  it("sends no prompt otherwise", async () => {
    expect(await prompt()).toBeNull();
  });
});

describe("linear workspace", () => {
  it("saves the workspace beside the person, from one query", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [GRAPHQL]: () =>
        Response.json({
          data: {
            viewer: {
              id: "user-1",
              name: "Sam Lee",
              email: "sam@acme.example",
              organization: { id: "org-1", name: "Acme" },
            },
          },
        }),
    });

    const result = await method.exchangeCode(callback);

    expect(result.metadata).toEqual({
      username: "sam@acme.example",
      name: "Sam Lee",
      workspaceId: "org-1",
      workspaceName: "Acme",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain(
      "organization { id name }",
    );
  });

  it.each([
    ["an error status", () => new Response("nope", { status: 500 })],
    ["a body that is not JSON", () => new Response("<html>")],
    [
      "a thrown fetch",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])("still signs in on %s", async (_name, answer) => {
    stubFetch({ [TOKEN]: token, [GRAPHQL]: answer });

    const result = await method.exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toBeUndefined();
  });
});
