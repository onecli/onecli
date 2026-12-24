/**
 * Acceptance walk for what a new credential may be used by, over the REAL
 * public interfaces: the `/v1` connect and secret routes the dashboard, the
 * CLI and the SDK call, and the `/v2` reads of a service's permissions and
 * of an agent session, through `createApiApp` with a signed-in vault owner,
 * on real PostgreSQL. A permission is the vault's, the same for every agent
 * session on it. A session holds only the services it was given.
 *
 *  1. The user connects an app from the VAULT (no session): the vault gets
 *     the app's default permission (everything allowed), and no session is
 *     given the service.
 *  2. A custom secret is allowed for nobody: its permission is not set and
 *     no session is given it.
 *  3. A second account lands the same way. A customized permission
 *     survives a re-add of the same account (add-only), and still no
 *     session is given the service: a person adds a service to a session.
 */
import { oneLevel } from "../testing/one-level";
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
// A different ORGANIZATION entirely, with its own workspace: the
// cross-tenant planted control, beyond the sibling-workspace one.
const FOREIGN_ORG = `${P}foreign-org`;
const FOREIGN_ORG_WORKSPACE = `${P}foreign-org-ws`;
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

const inOrganization = { "x-organization-id": ORG };

interface Permissions {
  service: string | null;
  tools: { tool: string; level: string | null }[];
}

/** What agents may do with a service, as `/v2` answers it. */
const permissionsOf = async (serviceId: string) => {
  const res = await call(
    "GET",
    `/v2/services/${serviceId}/permissions`,
    undefined,
    inOrganization,
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json as Permissions;
};

/** The services an agent session was given, as `/v2` answers them. */
const servicesOf = async (sessionId: string) => {
  const res = await call(
    "GET",
    `/v2/agent-sessions/${sessionId}`,
    undefined,
    inOrganization,
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return (res.json as { services: { id: string }[] }).services
    .map((service) => service.id)
    .sort();
};

/** A live agent session, given no service. */
const makeSession = (
  id: string,
  vaultId: string = VAULT,
  organizationId: string = ORG,
) =>
  db.agentSession.create({
    data: {
      id,
      organizationId,
      vaultId,
      name: id,
      tokenId: `${id}-token`,
      secretHash: `${id}-hash`,
      startedVia: "dashboard",
    },
  });

const createSecret = async (
  path: "/v1/secrets" | "/v1/org/secrets",
  input: Record<string, unknown>,
) => {
  const res = await call("POST", path, input);
  expect(res.status).toBe(201);
  return res.json as { id: string; allowedOnVault: boolean };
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
  currentSession = { id: OWNER, email: `${OWNER}@example.com` };
});

afterAll(async () => {
  if (!PROOF_URL) return;
  vi.unstubAllGlobals();
  await cleanup();
});

describe.skipIf(!PROOF_URL)(
  "what a new credential may be used by, as the API's callers see it",
  () => {
    it("allowed on the vault, whoever connects it, given to no session, and add-only", async () => {
      const alpha = await makeSession(`${P}alpha`);
      const beta = await makeSession(`${P}beta`);

      // 1. Connect an app from the vault: the vault's default, no session.
      const connect = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_wire_key" },
        label: "mail@aawire.test",
      });
      expect(connect.status).toBe(200);
      const connectionId = (connect.json as { connection: { id: string } })
        .connection.id;
      expect(connect.json).toMatchObject({ connectionId });
      const everythingAllowed = await permissionsOf(connectionId);
      expect(everythingAllowed.service).toBe("allow");
      expect(everythingAllowed.tools.length).toBeGreaterThan(0);
      expect(
        everythingAllowed.tools.filter((tool) => tool.level !== "allow"),
      ).toEqual([]);
      for (const session of [alpha, beta]) {
        expect(await servicesOf(session.id)).toEqual([]);
      }

      // 2. A custom secret is allowed for nobody, and in no session.
      const custom = await createSecret("/v1/secrets", {
        name: "Custom API",
        type: "generic",
        value: "custom-wire-value",
        hostPattern: "api.example.com",
        injectionConfig: { headerName: "x-api-key" },
      });
      expect(custom.allowedOnVault).toBe(false);
      expect(await permissionsOf(custom.id)).toEqual(oneLevel(null));
      for (const session of [alpha, beta]) {
        expect(await servicesOf(session.id)).not.toContain(custom.id);
      }

      // 3. A second account: allowed on the vault like the first, and in
      // no session.
      const fromAlpha = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_alpha_key" },
        label: "alpha@aawire.test",
      });
      expect(fromAlpha.status).toBe(200);
      const alphaConnection = (fromAlpha.json as { connection: { id: string } })
        .connection.id;
      expect(await permissionsOf(alphaConnection)).toEqual(
        await permissionsOf(connectionId),
      );
      expect(await servicesOf(alpha.id)).toEqual([]);
      expect(await servicesOf(beta.id)).toEqual([]);

      // Narrowed by hand; the same account is added again: the choice
      // survives.
      const narrow = await call(
        "PUT",
        `/v2/services/${alphaConnection}/permissions`,
        {
          service: "never",
          tools: [{ tool: "list_emails", level: "allow" }],
        },
        inOrganization,
      );
      expect(narrow.status, JSON.stringify(narrow.json)).toBe(200);
      const narrowed = await permissionsOf(alphaConnection);
      expect(narrowed.service).toBe("never");
      expect(
        narrowed.tools.filter((tool) => tool.level === "allow"),
      ).toMatchObject([{ tool: "list_emails" }]);
      const fromBeta = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_alpha_key_rotated" },
        label: "alpha@aawire.test",
      });
      expect(fromBeta.status).toBe(200);
      // A re-add carries no `connection` (nothing was created).
      expect(fromBeta.json).toEqual({
        success: true,
        connectionId: alphaConnection,
      });
      expect(await permissionsOf(alphaConnection)).toEqual(narrowed);
      expect(await permissionsOf(connectionId)).toEqual(everythingAllowed);
      expect(await servicesOf(alpha.id)).toEqual([]);
      expect(await servicesOf(beta.id)).toEqual([]);

      // Nothing in the audit carries a stored value.
      const audit = await db.auditLog.findMany({
        where: { workspaceId: VAULT },
        select: { metadata: true },
      });
      expect(audit.length).toBeGreaterThan(0);
      expect(JSON.stringify(audit)).not.toMatch(/custom-wire-value|re_/);
    });

    it("a reconnect keeps the vault's permissions exactly as they were", async () => {
      const keeper = await makeSession(`${P}keeper`);
      const connect = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key" },
        label: "keep@aawire.test",
      });
      expect(connect.status).toBe(200);
      const connectionId = (connect.json as { connection: { id: string } })
        .connection.id;

      // The user narrows it: reads allowed, sending needs approval,
      // everything else never.
      const narrowed = await call(
        "PUT",
        `/v2/services/${connectionId}/permissions`,
        {
          service: "never",
          tools: [
            { tool: "get_email", level: "allow" },
            { tool: "list_emails", level: "allow" },
            { tool: "send_email", level: "ask" },
          ],
        },
        inOrganization,
      );
      expect(narrowed.status, JSON.stringify(narrowed.json)).toBe(200);

      const before = await permissionsOf(connectionId);
      expect(before.service).toBe("never");
      expect(before.tools.filter((tool) => tool.level === "ask")).toMatchObject(
        [{ tool: "send_email" }],
      );

      // Reconnect by id (the menu's Reconnect)...
      const byId = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key_rotated" },
        connectionId,
      });
      expect(byId.status).toBe(200);
      expect(await permissionsOf(connectionId)).toEqual(before);

      // ...and by re-adding the same account name.
      const byName = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_keep_key_rotated_again" },
        label: "keep@aawire.test",
      });
      expect(byName.status).toBe(200);
      expect(await permissionsOf(connectionId)).toEqual(before);
      expect(await servicesOf(keeper.id)).toEqual([]);
    });
  },
);
