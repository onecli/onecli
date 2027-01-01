import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { getApp } from "./registry";

const app = getApp("ticktick");
const method = app?.connectionMethod;
if (method?.type !== "oauth") throw new Error("expected TickTick OAuth");

const redirectUri = "https://onecli.example/v1/apps/ticktick/callback";
const callback = {
  appCredentials: { clientId: "client-id", clientSecret: "client-secret" },
  callbackParams: { code: "auth-code" },
  redirectUri,
};
const host = "api.ticktick.com";
const tokenUrl = "https://ticktick.com/oauth/token";
const projectUrl = `https://${host}/open/v1/project`;

const stubFetch = (
  token: Response,
  probe: Response | Error = Response.json([]),
) => {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    if (input === tokenUrl) return token;
    if (input === projectUrl) {
      if (probe instanceof Error) throw probe;
      return probe;
    }
    throw new Error("Unexpected URL");
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

afterEach(() => vi.unstubAllGlobals());

describe("TickTick OAuth", () => {
  it("registers the app icon and sends the OAuth authorization parameters", async () => {
    expect(
      existsSync(
        new URL(`../../../../apps/web/public${app?.icon}`, import.meta.url),
      ),
    ).toBe(true);
    const url = new URL(
      await method.buildAuthUrl({
        ...callback,
        scopes: method.defaultScopes ?? [],
        state: "signed-state",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://ticktick.com/oauth/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client-id",
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "tasks:read tasks:write",
      state: "signed-state",
    });
  });

  it("exchanges the code using Basic auth and checks the read grant", async () => {
    const fetchMock = stubFetch(
      Response.json({
        access_token: "test-token",
        scope: "tasks:read",
      }),
    );
    const result = await method.exchangeCode(callback);
    expect(result.credentials.access_token).toBe("test-token");
    expect(result.scopes).toEqual(["tasks:read"]);
    const request = fetchMock.mock.calls[0]?.[1];
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    expect(Object.fromEntries(request?.body as URLSearchParams)).toEqual({
      code: "auth-code",
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      scope: "tasks:read tasks:write",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      projectUrl,
      expect.objectContaining({
        headers: { Authorization: "Bearer test-token" },
        redirect: "error",
      }),
    );
  });

  it("keeps the requested scopes when the response omits them and the probe is unavailable", async () => {
    stubFetch(
      Response.json({ access_token: "test-token" }),
      new TypeError("offline"),
    );
    expect((await method.exchangeCode(callback)).scopes).toEqual([
      "tasks:read",
      "tasks:write",
    ]);
  });

  it("skips the read probe for a write-only grant", async () => {
    const fetchMock = stubFetch(
      Response.json({ access_token: "test-token", scope: "tasks:write" }),
    );
    expect((await method.exchangeCode(callback)).scopes).toEqual([
      "tasks:write",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports an authorization callback failure before sending a request", async () => {
    const fetchMock = stubFetch(Response.json({ access_token: "test-token" }));
    await expect(
      method.exchangeCode({
        ...callback,
        callbackParams: { error: "access_denied" },
      }),
    ).rejects.toThrow("authorization code");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed token response before probing", async () => {
    const fetchMock = stubFetch(Response.json({ access_token: 42 }));
    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "Invalid TickTick token response",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a token the projects endpoint rejects", async () => {
    stubFetch(
      Response.json({ access_token: "test-token" }),
      new Response(null, { status: 401 }),
    );
    await expect(method.exchangeCode(callback)).rejects.toThrow(
      "rejected the access token",
    );
  });
});

describe("TickTick permissions", () => {
  const matches = (
    tool: string,
    method: string,
    path: string,
    requestHost = host,
  ) =>
    appTargetMatches(
      {
        host: requestHost,
        method,
        path,
        hasInjections: true,
        isLlmHost: false,
      },
      "ticktick",
      [tool],
      null,
      false,
    );

  it.each([
    ["list_projects", "GET", "/open/v1/project"],
    ["get_project", "GET", "/open/v1/project/p"],
    ["get_project_data", "GET", "/open/v1/project/p/data"],
    ["get_task", "GET", "/open/v1/project/p/task/t"],
    ["create_project", "POST", "/open/v1/project"],
    ["update_project", "POST", "/open/v1/project/p"],
    ["create_task", "POST", "/open/v1/task"],
    ["update_task", "POST", "/open/v1/task/t"],
    ["complete_task", "POST", "/open/v1/project/p/task/t/complete"],
    ["delete_task", "DELETE", "/open/v1/project/p/task/t"],
    ["delete_project", "DELETE", "/open/v1/project/p"],
  ])("matches %s on its documented method and path", (tool, verb, path) => {
    expect(matches(tool, verb, path)).toBe(true);
    expect(matches(tool, verb, path, "ticktick.com")).toBe(false);
    expect(matches(tool, "PUT", path)).toBe(false);
  });

  it("keeps nested routes and destructive operations outside read and update permissions", () => {
    expect(matches("get_project", "GET", "/open/v1/project/p/data")).toBe(
      false,
    );
    expect(matches("get_task", "DELETE", "/open/v1/project/p/task/t")).toBe(
      false,
    );
    expect(
      matches("update_project", "POST", "/open/v1/project/p/task/t/complete"),
    ).toBe(false);
    expect(matches("update_task", "POST", "/open/v1/task/t/complete")).toBe(
      false,
    );
    expect(matches("create_task", "POST", "/open/v1/project/p/task")).toBe(
      false,
    );
    expect(
      matches("delete_project", "DELETE", "/open/v1/project/p/task/t"),
    ).toBe(false);
  });
});
