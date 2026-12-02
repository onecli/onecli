import { beforeEach, describe, expect, it, vi } from "vitest";

// The grant compiler's laws, at the service layer with the db mocked at the
// boundary (recorder pattern — where/create shapes are asserted; the SQL
// behavior itself is proven by grants-service.pg.test.ts against real PG):
// catalog validation, the plan gate for ask-tools, the org-permitting fence,
// the compiled stack shape, and write-skipping idempotence.

const gate = vi.hoisted(() => ({ assertAllowed: vi.fn(async () => {}) }));

const state = vi.hoisted(() => ({
  calls: [] as { model: string; op: string; args: unknown }[],
  results: new Map<string, unknown>(),
  createSeq: 0,
}));

const record = vi.hoisted(
  () =>
    (model: string) =>
    (op: string) =>
    async (args: unknown): Promise<unknown> => {
      state.calls.push({ model, op, args });
      if (op === "aggregate") {
        return { _max: { priority: 4, generation: 1 } };
      }
      if (op === "create") {
        state.createSeq += 1;
        return { id: `created-${String(state.createSeq)}` };
      }
      const canned = state.results.get(`${model}.${op}`);
      if (typeof canned === "function") return (canned as () => unknown)();
      if (canned !== undefined) return canned;
      if (op === "findMany") return [];
      if (op === "deleteMany") return { count: 0 };
      return null;
    },
);

vi.mock("../providers", () => ({
  getRuleActionGate: () => gate,
}));

vi.mock("@onecli/db", () => {
  const model = (name: string) => ({
    findFirst: record(name)("findFirst"),
    findMany: record(name)("findMany"),
    aggregate: record(name)("aggregate"),
    create: record(name)("create"),
    createMany: record(name)("createMany"),
    deleteMany: record(name)("deleteMany"),
    // No permission rules in this scope.
    count: async () => 0,
  });
  const tx = {
    $executeRaw: async (...args: unknown[]) => {
      state.calls.push({ model: "$lock", op: "executeRaw", args });
      return 0;
    },
    policyRuleV2: model("policyRuleV2"),
    policyRuleIdentity: model("policyRuleIdentity"),
    policyRuleTarget: model("policyRuleTarget"),
    agent: model("agent"),
    // No agent has a profile row: every write takes the grant path.
    agentProfile: model("agentProfile"),
  };
  return {
    Prisma: { JsonNull: "JsonNull" },
    db: {
      agent: model("agent"),
      appConnection: model("appConnection"),
      secret: model("secret"),
      policyRuleV2: model("policyRuleV2"),
      agentProfile: model("agentProfile"),
      $transaction: async (cb: (t: typeof tx) => Promise<unknown>) => {
        state.calls.push({ model: "$transaction", op: "begin", args: null });
        return cb(tx);
      },
    },
  };
});

const { registerAppPermission } = await import("../apps/app-permissions");
const { setConnectionGrant, removeConnectionGrant } =
  await import("./grants-service");

registerAppPermission({
  provider: "granttest",
  groups: [
    {
      category: "read",
      tools: [
        {
          id: "t-read",
          name: "Read",
          description: "read",
          hostPattern: "api.granttest.example",
          pathPattern: "/read",
          method: "GET",
        },
      ],
    },
    {
      category: "write",
      tools: [
        {
          id: "t-write",
          name: "Write",
          description: "write",
          hostPattern: "api.granttest.example",
          pathPattern: "/write",
          method: "POST",
        },
        {
          id: "t-delete",
          name: "Delete",
          description: "delete",
          hostPattern: "api.granttest.example",
          pathPattern: "/delete",
          method: "DELETE",
        },
      ],
    },
  ],
});

const SCOPE = { workspaceId: "p1", organizationId: "org-1" };
const AGENT = { id: "agent-1", name: "Cody" };
const CONNECTION = {
  id: "conn-1",
  provider: "granttest",
  label: "work@example.com",
  scope: "workspace",
};

const callsOf = (model: string, op: string) =>
  state.calls.filter((c) => c.model === model && c.op === op);

beforeEach(() => {
  state.calls = [];
  state.results = new Map();
  state.createSeq = 0;
  gate.assertAllowed.mockClear();
  state.results.set("agent.findFirst", AGENT);
  state.results.set("appConnection.findFirst", CONNECTION);
});

/** The agent's profile row, on this vault's profile. */
const onVault = () =>
  state.results.set("agentProfile.findFirst", {
    profile: { vault: { vaultId: "p1" } },
  });

// The writes themselves (the vault's permission rows) are proven on real
// PostgreSQL in `grants-profile.pg.test`. Here: the refusals that come
// before any write.
describe("setConnectionGrant refusals", () => {
  it("an agent with no profile row has no access: 409, nothing written", async () => {
    await expect(
      setConnectionGrant(SCOPE, "agent-1", "conn-1", { access: "full" }, "u"),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This agent is not on a vault.",
    });
    expect(callsOf("$transaction", "begin")).toHaveLength(0);
    await expect(
      removeConnectionGrant(SCOPE, "agent-1", "conn-1", "u"),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("an agent on ANOTHER vault's profile is refused", async () => {
    state.results.set("agentProfile.findFirst", {
      profile: { vault: { vaultId: "other-vault" } },
    });
    await expect(
      setConnectionGrant(SCOPE, "agent-1", "conn-1", { access: "full" }, "u"),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(callsOf("$transaction", "begin")).toHaveLength(0);
  });

  it("the profile read is fenced by organization", async () => {
    await expect(
      setConnectionGrant(SCOPE, "agent-1", "conn-1", { access: "full" }, "u"),
    ).rejects.toThrow();
    expect(
      (
        callsOf("agentProfile", "findFirst")[0]?.args as {
          where: Record<string, unknown>;
        }
      ).where,
    ).toEqual({ agentId: "agent-1", organizationId: "org-1" });
  });

  it("rejects unknown tool ids naming them (422)", async () => {
    onVault();
    await expect(
      setConnectionGrant(
        SCOPE,
        "agent-1",
        "conn-1",
        { access: "custom", allow: ["nope"], ask: [] },
        "user-1",
      ),
    ).rejects.toThrow('Unknown tool id(s) for "granttest": nope');
    expect(callsOf("$transaction", "begin")).toHaveLength(0);
  });

  it("rejects per-tool grants for a catalog-less provider", async () => {
    onVault();
    state.results.set("appConnection.findFirst", {
      ...CONNECTION,
      provider: "no-catalog-app",
    });
    await expect(
      setConnectionGrant(
        SCOPE,
        "agent-1",
        "conn-1",
        { access: "custom", allow: ["anything"], ask: [] },
        "user-1",
      ),
    ).rejects.toThrow("has none");
  });

  it("fences the connection to the workspace + org-shared pool; a miss is NOT_FOUND", async () => {
    onVault();
    state.results.set("appConnection.findFirst", null);
    await expect(
      setConnectionGrant(
        SCOPE,
        "agent-1",
        "conn-foreign",
        { access: "full" },
        "user-1",
      ),
    ).rejects.toThrow("Connection not found");
    const where = (
      callsOf("appConnection", "findFirst")[0]?.args as {
        where: Record<string, unknown>;
      }
    ).where;
    expect(where).toEqual({
      deletedAt: null,
      id: "conn-foreign",
      OR: [
        { workspaceId: "p1" },
        { organizationId: "org-1", scope: "organization" },
      ],
    });
  });
});
