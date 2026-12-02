/**
 * Acceptance walk for who a new credential is on for, over the REAL public
 * interfaces: the `/v1` routes the dashboard, the CLI and the SDK call,
 * through `createApiApp` with a signed-in workspace owner, on real
 * PostgreSQL. Every agent is a vault agent (a profile row on the vault's
 * profile), so what one agent is given, the vault gives every agent on it:
 *
 *  1. The user connects an app from the VAULT (no agent): the vault gets
 *     the app's default permission (everything allowed), so every agent on
 *     it reads it, and the credential reflection lists it as injectable.
 *  2. A custom secret is on for nobody either, and the "choose agents" view
 *     lists both agents, off.
 *  3. Connecting from an AGENT lands the same way, and a customized
 *     permission survives a re-add of the same account (add-only).
 *  4. A foreign agent id is refused (404) and leaves no connection behind;
 *     an organization connect naming an agent is a 400.
 *  5. An agent with no profile row (from before 3.0) has no access: a
 *     connect from it stores the connection and grants nothing.
 *  6. Planted control: no rule ever names an agent.
 *
 * The service-level laws are proven row by row in
 * `agent-connect-grant-service.pg.test`; this suite proves what a caller of
 * the API observes.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;

const P = "aawire-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const OTHER_WORKSPACE = `${P}other-ws`;
/** A vault: a workspace with its access profile. */
const VAULT = `${P}vault`;
const OWNER = `${P}owner`;
const FOREIGN_AGENT = `${P}foreign-agent`;
// A different ORGANIZATION entirely, with its own workspace and agent: the
// cross-tenant planted control, beyond the sibling-workspace one.
const FOREIGN_ORG = `${P}foreign-org`;
const FOREIGN_ORG_WORKSPACE = `${P}foreign-org-ws`;
const FOREIGN_ORG_AGENT = `${P}foreign-org-agent`;
const SELF_URL = "https://api.aawire.test";

let currentSession: { id: string; email: string } | null = null;
const inWorkspace = { "x-workspace-id": VAULT };

const call = async (
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) => {
  const res = await app.request(path, {
    method,
    headers: {
      ...inWorkspace,
      ...extraHeaders,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as unknown) : null,
  };
};

interface Grants {
  connections: { connectionId: string; access: string }[];
  secrets: { secretId: string }[];
}
interface Effective {
  connections: { id: string }[];
  secrets: { id: string }[];
}

const grantsOf = async (agentId: string) => {
  const res = await call("GET", `/v1/agents/${agentId}/grants`);
  expect(res.status).toBe(200);
  const g = res.json as Grants;
  return {
    connections: g.connections
      .map((c) => `${c.connectionId}:${c.access}`)
      .sort(),
    secrets: g.secrets.map((s) => s.secretId).sort(),
  };
};

/** What the gateway will inject for the agent: the reflection reads the
 * PUBLISHED rule set with the same selection as `inject_select.rs`. */
const injectableFor = async (agentId: string) => {
  const res = await call("GET", `/v1/agents/${agentId}/effective-credentials`);
  expect(res.status).toBe(200);
  const e = res.json as Effective;
  return {
    connections: e.connections.map((c) => c.id).sort(),
    secrets: e.secrets.map((s) => s.id).sort(),
  };
};

/** A vault agent, as connect makes one; `onProfile: false` is an agent
 * from before 3.0, with no row and so no access. */
const makeAgent = async (identifier: string, onProfile = true) => {
  const agent = await db.agent.create({
    data: { id: identifier, identifier, name: identifier, workspaceId: VAULT },
  });
  if (onProfile) {
    const link = await db.accessProfileVault.findFirstOrThrow({
      where: { vaultId: VAULT, organizationId: ORG },
    });
    await db.agentProfile.create({
      data: {
        agentId: agent.id,
        profileId: link.profileId,
        organizationId: ORG,
      },
    });
  }
  return agent;
};

const createSecret = async (
  path: "/v1/secrets" | "/v1/org/secrets",
  input: Record<string, unknown>,
) => {
  const res = await call("POST", path, input);
  expect(res.status).toBe(201);
  return res.json as { id: string; attachedAgents?: string[] };
};

const cleanup = async () => {
  const workspaces = [WORKSPACE, OTHER_WORKSPACE, FOREIGN_ORG_WORKSPACE, VAULT];
  const scoped = {
    OR: [
      { workspaceId: { in: workspaces } },
      { organizationId: { in: [ORG, FOREIGN_ORG] } },
    ],
  };
  await db.policyRuleV2.deleteMany({ where: scoped });
  // By user too: the org-secret write audits at org scope, with no workspace.
  await db.auditLog.deleteMany({
    where: {
      OR: [{ workspaceId: { in: workspaces } }, { userId: OWNER }],
    },
  });
  await db.appConnection.deleteMany({ where: scoped });
  await db.secret.deleteMany({ where: scoped });
  await db.agent.deleteMany({ where: { workspaceId: { in: workspaces } } });
  await db.workspaceAccess.deleteMany({
    where: { workspaceId: { in: workspaces } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.workspace.deleteMany({ where: { id: { in: workspaces } } });
  // A vault's access profile is the organization's, not the workspace's.
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.organization.deleteMany({
    where: { id: { in: [ORG, FOREIGN_ORG] } },
  });
  await db.user.deleteMany({ where: { id: OWNER } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  (await import("../testing/build-capabilities")).installTestCapabilities(
    false,
  );
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  // Hermetic: the connect route's metadata lookup and the gateway cache
  // flush are outbound calls this walk must not make.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
  ({ db } = await import("@onecli/db"));
  const providers = await import("../providers");
  providers.initSelfUrl(SELF_URL);
  const { createApiApp } = await import("../app");
  app = createApiApp(
    { getSession: async () => currentSession },
    { selfUrl: SELF_URL },
  );

  await cleanup();
  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  for (const id of [WORKSPACE, OTHER_WORKSPACE]) {
    await db.workspace.create({ data: { id, name: id, organizationId: ORG } });
  }
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
      externalAuthId: OWNER,
      name: "Olive Owner",
    },
  });
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: OWNER,
      userEmail: `${OWNER}@example.com`,
      role: "owner",
    },
  });
  const { vaultAccessProfileCreate } =
    await import("../services/access-profile-service");
  await db.workspace.create({
    data: {
      id: VAULT,
      name: VAULT,
      slug: VAULT,
      organizationId: ORG,
      accessProfile: vaultAccessProfileCreate(ORG),
    },
  });
  for (const workspaceId of [WORKSPACE, VAULT]) {
    await db.workspaceAccess.create({
      data: { workspaceId, userId: OWNER, role: "owner" },
    });
  }
  await db.agent.create({
    data: {
      id: FOREIGN_AGENT,
      identifier: FOREIGN_AGENT,
      name: "Foreign",
      workspaceId: OTHER_WORKSPACE,
    },
  });
  await db.organization.create({
    data: { id: FOREIGN_ORG, name: FOREIGN_ORG, slug: FOREIGN_ORG },
  });
  await db.workspace.create({
    data: {
      id: FOREIGN_ORG_WORKSPACE,
      name: FOREIGN_ORG_WORKSPACE,
      organizationId: FOREIGN_ORG,
    },
  });
  await db.agent.create({
    data: {
      id: FOREIGN_ORG_AGENT,
      identifier: FOREIGN_ORG_AGENT,
      name: "Other Org",
      workspaceId: FOREIGN_ORG_WORKSPACE,
    },
  });
  currentSession = { id: OWNER, email: `${OWNER}@example.com` };
});

afterAll(async () => {
  if (!PROOF_URL) return;
  vi.unstubAllGlobals();
  await cleanup();
});

describe.skipIf(!PROOF_URL)(
  "who a new credential is on for, as the API's callers see them",
  () => {
    it("on for the vault, whoever connects it, and add-only", async () => {
      const alpha = await makeAgent(`${P}alpha`);
      const beta = await makeAgent(`${P}beta`);

      // ── 1. Connect an app from the vault: the vault's default, for all.
      const connect = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_wire_key" },
        label: "mail@aawire.test",
      });
      expect(connect.status).toBe(200);
      const connectionId = (connect.json as { connection: { id: string } })
        .connection.id;
      expect(connect.json).toMatchObject({ connectionId });
      for (const agent of [alpha, beta]) {
        expect((await grantsOf(agent.id)).connections).toEqual([
          `${connectionId}:full`,
        ]);
        expect((await injectableFor(agent.id)).connections).toEqual([
          connectionId,
        ]);
      }

      // ── 2. A custom secret is on for nobody; its view lists both, off.
      const custom = await createSecret("/v1/secrets", {
        name: "Custom API",
        type: "generic",
        value: "custom-wire-value",
        hostPattern: "api.example.com",
        injectionConfig: { headerName: "x-api-key" },
      });
      expect(custom.attachedAgents).toEqual([]);
      expect((await injectableFor(alpha.id)).secrets).not.toContain(custom.id);
      const access = await call("GET", `/v1/secrets/${custom.id}/agents`);
      expect(access.status).toBe(200);
      expect(
        (
          access.json as { agents: { agentId: string; granted: boolean }[] }
        ).agents
          .map((a) => `${a.agentId}:${a.granted}`)
          .sort(),
      ).toEqual([`${alpha.id}:false`, `${beta.id}:false`].sort());

      // ── 3. Connect from alpha: on for the vault, so for beta too.
      const alsoOn = `${connectionId}:full`;
      const fromAlpha = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_alpha_key" },
        label: "alpha@aawire.test",
        agentId: alpha.id,
      });
      expect(fromAlpha.status).toBe(200);
      const alphaConnection = (fromAlpha.json as { connection: { id: string } })
        .connection.id;
      for (const agent of [alpha, beta]) {
        expect((await grantsOf(agent.id)).connections).toEqual(
          [alsoOn, `${alphaConnection}:full`].sort(),
        );
        expect((await injectableFor(agent.id)).connections).toEqual(
          [connectionId, alphaConnection].sort(),
        );
      }

      // Narrowed by hand; beta re-adds the same account from its own
      // page: the choice survives.
      const narrow = await call(
        "PUT",
        `/v1/agents/${alpha.id}/grants/connections/${alphaConnection}`,
        {
          access: "custom",
          allow: ["list_emails"],
          ask: [],
          otherReads: "never",
          otherWrites: "never",
        },
      );
      expect(narrow.status, JSON.stringify(narrow.json)).toBe(200);
      const fromBeta = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_alpha_key_rotated" },
        label: "alpha@aawire.test",
        agentId: beta.id,
      });
      expect(fromBeta.status).toBe(200);
      // A re-add carries no `connection` (nothing was created).
      expect(fromBeta.json).toEqual({
        success: true,
        connectionId: alphaConnection,
      });
      for (const agent of [alpha, beta]) {
        expect((await grantsOf(agent.id)).connections).toEqual(
          [alsoOn, `${alphaConnection}:custom`].sort(),
        );
      }

      // ── 4. A foreign agent id is refused and leaves nothing behind.
      const before = await db.appConnection.count({
        where: { workspaceId: VAULT },
      });
      const foreign = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_foreign_key" },
        label: "foreign@aawire.test",
        agentId: FOREIGN_AGENT,
      });
      expect(foreign.status).toBe(404);
      // …and so is an agent of another ORGANIZATION.
      const otherOrg = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_other_org_key" },
        label: "other-org@aawire.test",
        agentId: FOREIGN_ORG_AGENT,
      });
      expect(otherOrg.status).toBe(404);
      expect(
        await db.appConnection.count({ where: { workspaceId: VAULT } }),
      ).toBe(before);
      // An org-level connect has no agent to turn on: a 400, nothing stored.
      const orgBefore = await db.appConnection.count({
        where: { organizationId: ORG, scope: "organization" },
      });
      const orgConnect = await call(
        "POST",
        "/v1/apps/resend/connect",
        {
          fields: { apiKey: "re_org_key" },
          label: "org@aawire.test",
          agentId: alpha.id,
        },
        { "x-organization-id": ORG },
      );
      expect(orgConnect.status).toBe(400);
      expect(JSON.stringify(orgConnect.json)).toContain(
        "An organization connection has no agent to turn on.",
      );
      expect(
        await db.appConnection.count({
          where: { organizationId: ORG, scope: "organization" },
        }),
      ).toBe(orgBefore);

      // ── 5. An agent with no profile row has no access.
      const old = await makeAgent(`${P}old`, false);
      const fromOld = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_old_key" },
        label: "old@aawire.test",
        agentId: old.id,
      });
      expect(fromOld.status).toBe(200);
      const oldConnection = (fromOld.json as { connection: { id: string } })
        .connection.id;
      // The connection is the vault's, but the old agent reads none of it.
      expect(oldConnection).toBeTruthy();
      expect(await grantsOf(old.id)).toEqual({ connections: [], secrets: [] });

      // ── 6. Planted control: no rule names an agent.
      expect(
        await db.policyRuleIdentity.count({
          where: {
            agentId: {
              in: [alpha.id, beta.id, old.id, FOREIGN_AGENT, FOREIGN_ORG_AGENT],
            },
          },
        }),
      ).toBe(0);

      // Nothing in the audit carries a stored value.
      const audit = await db.auditLog.findMany({
        where: { workspaceId: VAULT },
        select: { metadata: true },
      });
      expect(JSON.stringify(audit)).not.toMatch(/custom-wire-value|re_/);
    });

    it("a reconnect keeps the vault's permissions exactly as they were", async () => {
      const keeper = await makeAgent(`${P}keeper`);
      const connect = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key" },
        label: "keep@aawire.test",
        agentId: keeper.id,
      });
      expect(connect.status).toBe(200);
      const connectionId = (connect.json as { connection: { id: string } })
        .connection.id;

      // The user narrows it: reads allowed, sending needs approval, other
      // writes blocked.
      const narrowed = await call(
        "PUT",
        `/v1/agents/${keeper.id}/grants/connections/${connectionId}`,
        {
          access: "custom",
          allow: ["get_email", "list_emails"],
          ask: ["send_email"],
          otherReads: "never",
          otherWrites: "never",
        },
      );
      expect(narrowed.status, JSON.stringify(narrowed.json)).toBe(200);

      const permissionsOf = async () => {
        const res = await call("GET", `/v1/agents/${keeper.id}/grants`);
        expect(res.status).toBe(200);
        const grant = (
          res.json as {
            connections: (Record<string, unknown> & { connectionId: string })[];
          }
        ).connections.find((c) => c.connectionId === connectionId);
        expect(grant).toBeDefined();
        return grant;
      };
      const before = await permissionsOf();
      expect(before).toMatchObject({
        access: "custom",
        ask: ["send_email"],
      });

      // Reconnect by id (the ⋮ menu / card Reconnect)…
      const byId = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key_rotated" },
        connectionId,
      });
      expect(byId.status).toBe(200);
      expect(await permissionsOf()).toEqual(before);

      // …and by re-adding the same account name, from the same agent.
      const byName = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key_rotated_again" },
        label: "keep@aawire.test",
        agentId: keeper.id,
      });
      expect(byName.status).toBe(200);
      expect(await permissionsOf()).toEqual(before);
    });
  },
);
