import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpAuthorizationDecisionBodySchema } from "@onecli/api/lib/openapi/mcp-authorizations";
import { orgMcpAppBodySchema } from "@onecli/api/lib/openapi/org-mcp-apps";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { approve, apps, authorization, deny, setApp } = await import("./v2-mcp");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = () => {
  const init = apiFetch.mock.calls[0]?.[1];
  return {
    path: apiFetch.mock.calls[0]?.[0] ?? "",
    method: init?.method ?? "",
    organization: new Headers(init?.headers).get("X-Organization-Id"),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 chat apps over MCP, the person's side", () => {
  it("reads a request by its id, naming no organization", async () => {
    apiFetch.mockResolvedValue(json({ id: "r/1" }));
    await expect(authorization("r/1")).resolves.toEqual({ id: "r/1" });
    expect(call()).toMatchObject({
      method: "GET",
      path: "/v2/mcp-authorizations/r%2F1",
      organization: null,
    });
  });

  it("denies with no organization", async () => {
    apiFetch.mockResolvedValue(json({ redirectTo: "https://app.example/cb" }));
    await expect(deny("r1")).resolves.toEqual({
      redirectTo: "https://app.example/cb",
    });
    expect(call()).toMatchObject({
      method: "PATCH",
      path: "/v2/mcp-authorizations/r1",
      organization: null,
      body: { decision: "deny" },
    });
    expect(
      mcpAuthorizationDecisionBodySchema.safeParse(call().body).success,
    ).toBe(true);
  });

  it("approves in the vault's organization, with a body the API takes", async () => {
    apiFetch.mockResolvedValue(json({ redirectTo: "https://app.example/cb" }));
    await approve(
      "r1",
      { vaultId: "v1", services: ["svc1"], expiresIn: 3600 },
      "o2",
    );
    expect(call()).toMatchObject({
      method: "PATCH",
      path: "/v2/mcp-authorizations/r1",
      organization: "o2",
      body: {
        decision: "approve",
        vaultId: "v1",
        services: ["svc1"],
        expiresIn: 3600,
      },
    });
    expect(
      mcpAuthorizationDecisionBodySchema.safeParse(call().body).success,
    ).toBe(true);
  });

  it("never approves with an empty organization", () => {
    expect(() =>
      approve("r1", { vaultId: "v1", services: "all" }, " "),
    ).toThrow();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("lists the page's own apps, or a named organization's", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await apps();
    expect(call()).toMatchObject({
      method: "GET",
      path: "/v2/org/mcp-apps",
      organization: null,
    });
    apiFetch.mockClear();
    await apps("o2");
    expect(call().organization).toBe("o2");
    expect(() => apps("")).toThrow();
  });

  it("turns one app on or off", async () => {
    apiFetch.mockResolvedValue(
      json({
        id: "claude-code",
        name: "Claude Code",
        allowed: false,
        endedSessionCount: 2,
      }),
    );
    await expect(setApp("claude-code", false)).resolves.toMatchObject({
      endedSessionCount: 2,
    });
    expect(call()).toMatchObject({
      method: "PATCH",
      path: "/v2/org/mcp-apps/claude-code",
      body: { allowed: false },
    });
    expect(orgMcpAppBodySchema.safeParse(call().body).success).toBe(true);
  });
});
