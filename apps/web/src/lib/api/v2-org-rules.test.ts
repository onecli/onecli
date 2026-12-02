import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({
  apiFetch,
  getOrganizationId: () => "org-1",
  getWorkspaceId: () => null,
}));

const {
  create,
  list,
  orgRuleKeys: orgRuleKeysFor,
  remove,
  ruleVaults,
  update,
} = await import("./v2-org-rules");
const { V2ApiError } = await import("./v2-client");
const { queryKeysFor } = await import("./keys");
const queryKeys = queryKeysFor({ organizationId: "org-1" });
const orgRuleKeys = orgRuleKeysFor(queryKeys);

const RULE = {
  id: "r1",
  priority: 0,
  enabled: true,
  source: "custom",
  name: "No deletes",
  description: null,
  action: "block",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [],
  targets: [
    {
      kind: "network",
      hostPattern: "api.example.com",
      pathPattern: null,
      method: null,
    },
  ],
  createdAt: "2026-11-27T00:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const [path, init] = apiFetch.mock.calls[n] ?? [];
  return {
    path,
    method: init?.method,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    headers: new Headers(init?.headers),
  };
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 organization rules client", () => {
  it("reads every rule in one call, with no query", async () => {
    apiFetch.mockResolvedValue(json({ data: [RULE], nextCursor: null }));
    const page = await list();
    expect(page.data).toEqual([RULE]);
    expect(call()).toMatchObject({
      path: "/v2/org/rules",
      method: "GET",
      body: undefined,
    });
  });

  it("creates with the body and the dialog's idempotency key", async () => {
    apiFetch.mockResolvedValue(json(RULE, 201));
    const body = {
      name: "No deletes",
      action: "block" as const,
      targets: [{ kind: "network" as const, hostPattern: "api.example.com" }],
    };
    await create(body, "key-1");
    const sent = call();
    expect(sent.path).toBe("/v2/org/rules");
    expect(sent.method).toBe("POST");
    expect(sent.body).toEqual(body);
    expect(sent.headers.get("Idempotency-Key")).toBe("key-1");
  });

  it("patches one rule by its encoded id, with only the fields sent", async () => {
    apiFetch.mockResolvedValue(json({ ...RULE, enabled: false }));
    await update("r/1", { enabled: false });
    expect(call()).toMatchObject({
      path: "/v2/org/rules/r%2F1",
      method: "PATCH",
      body: { enabled: false },
    });
  });

  it("deletes one rule and reads no body from the 204", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(remove("r1")).resolves.toBeUndefined();
    expect(call()).toMatchObject({
      path: "/v2/org/rules/r1",
      method: "DELETE",
    });
  });

  it("throws the /v2 error with its code, message and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "forbidden",
            message: "Admins only.",
            details: [],
            requestId: "req-9",
          },
        },
        403,
      ),
    );
    const error = await list().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({
      status: 403,
      code: "forbidden",
      message: "Admins only.",
      requestId: "req-9",
    });
  });

  it("keeps its keys under the /v2 root, so a sweep of the root reaches them", () => {
    const root = queryKeys.v2.root();
    expect(orgRuleKeys.root().slice(0, root.length)).toEqual([...root]);
    expect(orgRuleKeys.list().slice(0, orgRuleKeys.root().length)).toEqual([
      ...orgRuleKeys.root(),
    ]);
    expect(
      orgRuleKeys.ruleVaults().slice(0, orgRuleKeys.root().length),
    ).toEqual([...orgRuleKeys.root()]);
  });

  it("asks for the vaults a rule may name without the personal vault, by name only", async () => {
    apiFetch.mockResolvedValue(
      json({
        data: [{ id: "v1", name: "Prod", slug: "prod", personal: false }],
        nextCursor: null,
      }),
    );
    expect(await ruleVaults()).toEqual([{ id: "v1", name: "Prod" }]);
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults");
    expect(url.searchParams.get("personal")).toBe("false");
    expect(url.searchParams.get("limit")).toBe("100");
  });
});
