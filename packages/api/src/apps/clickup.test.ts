import { afterEach, describe, expect, it, vi } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { clickupPermissions } from "./app-permissions/clickup";
import { clickup } from "./clickup";

const method = clickup.connectionMethod;
if (method.type !== "oauth") throw new Error("expected an OAuth definition");

const callback = {
  appCredentials: { clientId: "client-1", clientSecret: "secret-1" },
  callbackParams: { code: "code-1" },
  redirectUri: "https://api.acme.example/callback",
};

const stubFetch = (answers: Record<string, () => Response>) => {
  const fetchMock = vi.fn<typeof fetch>(
    async (input) =>
      answers[String(input)]?.() ?? new Response("nope", { status: 500 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

const TOKEN = "https://api.clickup.com/api/v2/oauth/token";
const USER = "https://api.clickup.com/api/v2/user";
const token = () =>
  Response.json({ access_token: "tok-1", token_type: "Bearer" });
const appTargetMatchesTool = (toolId: string, method: string, path: string) =>
  appTargetMatches(
    {
      method,
      host: "api.clickup.com",
      path,
      hasInjections: true,
      isLlmHost: false,
    },
    "clickup",
    [toolId],
    null,
    false,
  );

describe("clickup authorize URL", () => {
  it("sends the client, callback, and state without inventing OAuth scopes", async () => {
    const url = new URL(
      await method.buildAuthUrl({
        appCredentials: callback.appCredentials,
        redirectUri: callback.redirectUri,
        scopes: [],
        state: "state-1",
      }),
    );

    expect(url.origin + url.pathname).toBe("https://app.clickup.com/api");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(callback.redirectUri);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.has("scope")).toBe(false);
  });
});

describe("clickup OAuth exchange", () => {
  it("exchanges the code and saves the authorized user's metadata", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: token,
      [USER]: () =>
        Response.json({
          user: {
            id: 42,
            username: "Sam Lee",
            email: "sam@acme.example",
            profilePicture: "https://clickup.com/avatar.jpg",
          },
        }),
    });

    const result = await method.exchangeCode(callback);

    expect(result).toEqual({
      credentials: { access_token: "tok-1", token_type: "Bearer" },
      scopes: [],
      metadata: {
        username: "sam@acme.example",
        name: "Sam Lee",
        avatarUrl: "https://clickup.com/avatar.jpg",
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: "client-1",
        client_secret: "secret-1",
        code: "code-1",
      }),
      redirect: "error",
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      headers: { Authorization: "Bearer tok-1" },
      redirect: "error",
    });
  });

  it("connects when ClickUp cannot return identity metadata", async () => {
    stubFetch({
      [TOKEN]: token,
      [USER]: () => new Response("unavailable", { status: 503 }),
    });

    const result = await method.exchangeCode(callback);

    expect(result.credentials.access_token).toBe("tok-1");
    expect(result.metadata).toBeUndefined();
  });

  it("rejects a failed token exchange without probing identity", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: () => new Response("nope", { status: 401 }),
    });

    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "ClickUp token exchange failed: 401",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a successful token response with invalid JSON", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: () => new Response("not-json"),
    });

    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "ClickUp token exchange returned invalid JSON",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a successful token response without an access token", async () => {
    const fetchMock = stubFetch({
      [TOKEN]: () => Response.json({ token_type: "Bearer" }),
    });

    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "Failed to exchange code for token",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("clickup permissions", () => {
  it("keeps Docs and destructive task writes on explicit endpoints", () => {
    const reads = clickupPermissions.groups.find(
      (group) => group.category === "read",
    )!.tools;
    const writes = clickupPermissions.groups.find(
      (group) => group.category === "write",
    )!.tools;

    expect(reads.find((tool) => tool.id === "get_doc_page")).toMatchObject({
      pathPattern: "/api/v3/workspaces/*/docs/*/pages/*/",
      method: "GET",
    });
    expect(writes.find((tool) => tool.id === "update_doc_page")).toMatchObject({
      pathPattern: "/api/v3/workspaces/*/docs/*/pages/*/",
      method: "PUT",
    });
    expect(writes.find((tool) => tool.id === "delete_task")).toMatchObject({
      pathPattern: "/api/v2/task/*/",
      method: "DELETE",
    });
    expect(
      [...reads, ...writes].some((tool) =>
        [tool.pathPattern, ...(tool.aliasPatterns ?? [])].some((path) =>
          /^\/api\/v[23]\/\*$/.test(path),
        ),
      ),
    ).toBe(false);
  });

  it("matches task and Doc IDs without matching deeper subroutes", () => {
    expect(appTargetMatchesTool("get_task", "GET", "/api/v2/task/123")).toBe(
      true,
    );
    expect(
      appTargetMatchesTool("get_task", "GET", "/api/v2/task/123/comment"),
    ).toBe(false);
    expect(
      appTargetMatchesTool("get_task", "GET", "/api/v2/task/123/subtasks/"),
    ).toBe(false);
    expect(appTargetMatchesTool("update_task", "PUT", "/api/v2/task/123")).toBe(
      true,
    );
    expect(appTargetMatchesTool("update_task", "GET", "/api/v2/task/123")).toBe(
      false,
    );
    expect(
      appTargetMatchesTool("delete_task", "DELETE", "/api/v2/task/123"),
    ).toBe(true);
    expect(
      appTargetMatchesTool("delete_task", "DELETE", "/api/v2/task/123/comment"),
    ).toBe(false);
    expect(
      appTargetMatchesTool(
        "get_doc_page",
        "GET",
        "/api/v3/workspaces/1/docs/doc-1/pages/page-1",
      ),
    ).toBe(true);
    expect(
      appTargetMatchesTool(
        "get_doc_page",
        "GET",
        "/api/v3/workspaces/1/docs/doc-1/pages/page-1/children/",
      ),
    ).toBe(false);
    expect(
      appTargetMatchesTool(
        "update_doc_page",
        "PUT",
        "/api/v3/workspaces/1/docs/doc-1/pages/page-1",
      ),
    ).toBe(true);
    expect(
      appTargetMatchesTool(
        "update_doc_page",
        "POST",
        "/api/v3/workspaces/1/docs/doc-1/pages/page-1",
      ),
    ).toBe(false);
  });
});
