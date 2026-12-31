import { oneLevel } from "../testing/one-level";
import { randomBytes } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type {
  ServiceLinkHooks,
  LinkedServicesAsk,
} from "../providers/hooks/service-link-hooks";

/**
 * "Is this service shared with this vault?" in the permission write path, on
 * REAL PostgreSQL. The writer is the one shared code has for a service that
 * may be the organization's: the "always allow" tool flip
 * (`allowToolsOnVault`).
 *
 * The shared code asks a hook and never reads `item_vault_links`. So:
 *
 *   - with no hook installed nothing changed: an organization service is in
 *     no vault, and a link row planted by SQL gives nothing;
 *   - with a hook that answers yes for one vault, that vault's permissions
 *     take the service, and a second vault of the organization and another
 *     organization's vault refuse it;
 *   - the hook is asked with the organization, the vault, the table and
 *     the one id, and never for the vault's own service;
 *   - it is asked again inside the write's transaction, so a service taken
 *     away between the check and the write is refused;
 *   - the `/v2` service routes do not show a shared service;
 *   - the writer of a service's default rules, which the routes that share
 *     a service call.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type ToolAllow = typeof import("./vault-tool-allow");

let db: Db;
let toolAllow: ToolAllow;
let hooks: typeof import("../providers/hooks/service-link-hooks");

const P = "svhook-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const USER = `${P}user`;
/** The vault's own app. */
const OWN_CONN = `${P}own-conn`;
/** The organization's app: in no vault. */
const ORG_CONN = `${P}org-conn`;
/** The organization's key, for the `/v2` service routes. */
const ORG_SECRET = `${P}org-secret`;

const scope = { workspaceId: VAULT, organizationId: ORG };
const scope2 = { workspaceId: VAULT_2, organizationId: ORG };
const scopeOther = { workspaceId: OTHER_VAULT, organizationId: OTHER_ORG };

const NOT_IN_VAULT = {
  code: "NOT_FOUND",
  message: "Not in this vault.",
};

/** Every question the hook was asked, with the client it was asked on. */
const asked: { client: unknown; ask: LinkedServicesAsk }[] = [];
const keyOf = (ask: LinkedServicesAsk, id: string) =>
  [ask.organizationId, ask.vaultId, ask.table, id].join("|");

/** A hook that says yes for exactly these (organization, vault, service). */
const hookFor = (
  shared: { vault: string; table: "secret" | "connection"; id: string }[],
): Pick<ServiceLinkHooks, "linkedServiceIds"> => {
  const yes = new Set(
    shared.map((s) =>
      keyOf({ organizationId: ORG, vaultId: s.vault, table: s.table }, s.id),
    ),
  );
  return {
    linkedServiceIds: async (client, ask) => {
      asked.push({ client, ask });
      return (ask.ids ?? []).filter((id) => yes.has(keyOf(ask, id)));
    },
  };
};

const permissionRowsOn = (vaultId: string) =>
  db.policyRuleV2.count({
    where: { workspaceId: vaultId, status: "draft", source: "permission" },
  });

const allRuleRows = () =>
  db.policyRuleV2.count({
    where: {
      OR: [{ workspaceId: { in: VAULTS } }, { organizationId: { in: ORGS } }],
    },
  });

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.policyRuleV2.deleteMany({
    where: { workspaceId: { in: VAULTS } },
  });
  await db.policyRuleV2.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.serviceVaultLink.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: USER } });
};

/** The tool flip on the organization's app, for one vault. */
const allowTool = (s: typeof scope, connectionId = ORG_CONN) =>
  toolAllow.allowToolsOnVault(s, connectionId, ["update_record"], USER);

let fetchSpy: { mockRestore: () => void };

describe.skipIf(!PROOF_URL)(
  "an organization service on the permission write path (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // Read once, when the product's modules are first imported, which is
      // here. The second suite below connects an app, and a connect seals
      // the app's credentials.
      process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      toolAllow = await import("./vault-tool-allow");
      hooks = await import("../providers/hooks/service-link-hooks");
      fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}"));
      await reset();
    });

    afterAll(async () => {
      hooks.initServiceLinkHooks(null);
      await reset();
      fetchSpy.mockRestore();
      await db.$disconnect();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      hooks.initServiceLinkHooks(null);
      asked.length = 0;
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
      });
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      const vaults: [string, string][] = [
        [VAULT, ORG],
        [VAULT_2, ORG],
        [OTHER_VAULT, OTHER_ORG],
      ];
      for (const [vaultId, organizationId] of vaults) {
        await db.workspace.create({
          data: {
            id: vaultId,
            name: vaultId,
            slug: vaultId,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
      await db.appConnection.create({
        data: {
          id: OWN_CONN,
          workspaceId: VAULT,
          provider: "attio",
          label: "attio",
          scope: "workspace",
          status: "connected",
        },
      });
      await db.appConnection.create({
        data: {
          id: ORG_CONN,
          workspaceId: null,
          organizationId: ORG,
          provider: "attio",
          label: "org attio",
          scope: "organization",
          status: "connected",
        },
      });
      await db.secret.create({
        data: {
          id: ORG_SECRET,
          workspaceId: null,
          organizationId: ORG,
          scope: "organization",
          name: "org-k",
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
    });

    it("with no hook, a link row alone gives nothing: the writer answers 404", async () => {
      // Rows a build with the reader would act on: one for the vault, and
      // one for all vaults.
      await db.serviceVaultLink.create({
        data: {
          organizationId: ORG,
          appConnectionId: ORG_CONN,
          vaultId: VAULT,
        },
      });
      await db.serviceVaultLink.create({
        data: { organizationId: ORG, secretId: ORG_SECRET, vaultId: null },
      });
      await expect(allowTool(scope)).rejects.toMatchObject(NOT_IN_VAULT);
      expect(await allRuleRows()).toBe(0);
    });

    it("a hook that says yes for one vault opens the service to that vault only", async () => {
      hooks.initServiceLinkHooks(
        hookFor([{ vault: VAULT, table: "connection", id: ORG_CONN }]),
      );
      expect(await allowTool(scope)).toEqual({ changed: true });
      expect(await permissionRowsOn(VAULT)).toBe(1);
      expect(
        await db.policyRuleV2.count({
          where: {
            workspaceId: VAULT,
            source: "permission",
            targets: { some: { appConnectionId: ORG_CONN } },
          },
        }),
      ).toBeGreaterThan(0);

      // A second vault of the same organization: refused.
      await expect(allowTool(scope2)).rejects.toMatchObject(NOT_IN_VAULT);
      expect(await permissionRowsOn(VAULT_2)).toBe(0);

      // Another organization's vault: the service is outside its pool, so the
      // hook is not even asked.
      const before = asked.length;
      await expect(allowTool(scopeOther)).rejects.toMatchObject(NOT_IN_VAULT);
      expect(asked.length).toBe(before);
      expect(await permissionRowsOn(OTHER_VAULT)).toBe(0);
    });

    it("the hook is asked with the organization, the vault, the table and the one id", async () => {
      hooks.initServiceLinkHooks(
        hookFor([{ vault: VAULT, table: "connection", id: ORG_CONN }]),
      );
      await allowTool(scope);
      expect(asked.length).toBeGreaterThan(0);
      for (const { ask } of asked) {
        expect(ask).toEqual({
          organizationId: ORG,
          vaultId: VAULT,
          table: "connection",
          ids: [ORG_CONN],
        });
      }
      asked.length = 0;
      await expect(allowTool(scope2)).rejects.toMatchObject(NOT_IN_VAULT);
      expect(asked.map((a) => a.ask.vaultId)).toEqual([VAULT_2]);
    });

    it("the vault's own service never asks the hook", async () => {
      hooks.initServiceLinkHooks(hookFor([]));
      expect(await allowTool(scope, OWN_CONN)).toEqual({ changed: true });
      expect(asked).toEqual([]);
    });

    it("asked inside the write's transaction, under the vault's lock: a service taken away is refused", async () => {
      // The one question is asked where the write is made, so no answer
      // from before the lock is acted on.
      hooks.initServiceLinkHooks({
        linkedServiceIds: async (client, ask) => {
          asked.push({ client, ask });
          return [];
        },
      });
      await expect(allowTool(scope)).rejects.toMatchObject(NOT_IN_VAULT);
      expect(await allRuleRows()).toBe(0);
      // Asked once, on the transaction, never on the plain client: there
      // is no earlier answer for the write to act on.
      expect(asked).toHaveLength(1);
      expect(asked[0]?.client).not.toBe(db);
    });

    it("the /v2 service routes do not find a shared service, whatever the hook says", async () => {
      hooks.initServiceLinkHooks(
        hookFor([
          { vault: VAULT, table: "connection", id: ORG_CONN },
          { vault: VAULT, table: "secret", id: ORG_SECRET },
        ]),
      );
      const services = await import("./service-service");
      const caller = {
        userId: USER,
        organizationId: ORG,
        scope: "organization" as const,
        workspaceId: undefined,
      };
      for (const id of [ORG_CONN, ORG_SECRET]) {
        await expect(services.getService(caller, id)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(
          services.getServicePermissions(caller, id),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          services.putServicePermissions(caller, id, {
            service: "allow",
            tools: [],
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      expect(asked).toEqual([]);
      expect(await allRuleRows()).toBe(0);
    });
  },
);

describe.skipIf(!PROOF_URL)(
  "the writer of a service's default rules (real PostgreSQL)",
  () => {
    const P2 = "svdef-";
    const D_ORG = `${P2}org`;
    const D_VAULT = `${P2}vault`;
    const D_USER = `${P2}user`;
    const D_CONN = `${P2}org-conn`;
    const D_SECRET = `${P2}org-secret`;
    const scopeBase = { scope: "workspace" as const, workspaceId: D_VAULT };

    let perm: typeof import("./permission-service");
    let policy: typeof import("./policy-service");
    let defaults: typeof import("./service-default-permissions");
    let connections: typeof import("./connection-service");
    let spy: { mockRestore: () => void };

    const clean = async () => {
      await db.auditLog.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.policyRuleV2.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.appConnection.deleteMany({ where: { id: { startsWith: P2 } } });
      // The app a case connects in the vault has an id of its own.
      await db.appConnection.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.secret.deleteMany({ where: { id: { startsWith: P2 } } });
      await db.workspace.deleteMany({ where: { id: D_VAULT } });
      await db.accessProfile.deleteMany({ where: { organizationId: D_ORG } });
      await db.organization.deleteMany({ where: { id: D_ORG } });
      await db.user.deleteMany({ where: { id: D_USER } });
    };

    const read = async (
      service: import("./permission-service").PermissionService,
    ) =>
      perm.servicePermissionsFrom(
        service,
        await perm.loadVaultPermissionRules(D_ORG, D_VAULT),
      );

    /** The tools a rule on the service names itself, sorted. */
    const named = async (
      service: import("./permission-service").PermissionService,
    ) =>
      [
        ...perm.toolsWithOwnRow(
          service,
          await perm.loadVaultPermissionRules(D_ORG, D_VAULT),
        ),
      ].sort();

    const writeToolsOf = (provider: string) =>
      [...perm.toolClassesOf(provider)]
        .filter(([, c]) => c === "write")
        .map(([tool]) => tool)
        .sort();

    const writeDefault = (
      service: import("./permission-service").PermissionService,
    ) =>
      db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await defaults.writeServiceDefaultPermissionsInTx(
          tx,
          D_ORG,
          D_VAULT,
          service,
          D_USER,
        );
        await policy.publishDraftInTx(tx, scopeBase, D_USER);
      });

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      perm = await import("./permission-service");
      policy = await import("./policy-service");
      defaults = await import("./service-default-permissions");
      connections = await import("./connection-service");
      spy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}"));
    });

    afterAll(async () => {
      await clean();
      spy.mockRestore();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await clean();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: D_USER, email: `${D_USER}@x.test`, externalAuthId: D_USER },
      });
      await db.organization.create({
        data: { id: D_ORG, name: D_ORG, slug: D_ORG },
      });
      await db.workspace.create({
        data: {
          id: D_VAULT,
          name: D_VAULT,
          slug: D_VAULT,
          organizationId: D_ORG,
          accessProfile: vaultAccessProfileCreate(D_ORG),
        },
      });
      await db.appConnection.create({
        data: {
          id: D_CONN,
          workspaceId: null,
          organizationId: D_ORG,
          provider: "attio",
          label: D_CONN,
          scope: "organization",
          status: "connected",
        },
      });
      await db.secret.create({
        data: {
          id: D_SECRET,
          workspaceId: null,
          organizationId: D_ORG,
          scope: "organization",
          name: "org-k",
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
    });

    it("a key starts at always allow", async () => {
      const service = { table: "secret" as const, id: D_SECRET };
      expect((await read(service)).service).toBeNull();
      await writeDefault(service);
      expect(await read(service)).toEqual({
        ...oneLevel("allow"),
        ungranted: [],
      });
    });

    it("an app starts with what a new connect writes on the vault's own app, every tool named and allowed", async () => {
      // The reference: the product's own connect, in the vault.
      const made = await connections.createConnection(
        { workspaceId: D_VAULT },
        "attio",
        { access_token: "tok-shared-default" },
        { userId: D_USER },
      );
      const own = {
        table: "connection" as const,
        id: made.id,
        provider: "attio",
      };
      const reference = await read(own);
      expect(reference.service).toBe("allow");
      expect(reference.tools.every((t) => t.level === "allow")).toBe(true);
      const writes = writeToolsOf("attio");
      expect(writes.length).toBeGreaterThan(0);

      const service = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      await writeDefault(service);
      expect(await read(service)).toEqual(reference);
      // The levels alone cannot tell the two defaults apart: a tool with
      // no row of its own reads at the service's level, the same "allow".
      // What differs is the rows, and the approval card names a tool only
      // from a row that lists it.
      const rows = await named(service);
      expect(rows).toEqual(await named(own));
      expect(rows).toEqual(expect.arrayContaining(writes));
    });

    it("the default holds nothing for approval", async () => {
      const service = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      await writeDefault(service);
      const got = await read(service);
      expect(got.service).toBe("allow");
      for (const tool of got.tools) {
        expect(tool.level, tool.tool).toBe("allow");
      }
      expect(await named(service)).toEqual(
        [...perm.toolClassesOf("attio").keys()].sort(),
      );
      expect(
        await db.policyRuleV2.count({
          where: { workspaceId: D_VAULT, requireApproval: true },
        }),
      ).toBe(0);
    });

    it("an app with no tool catalog starts at allowed", async () => {
      // No tool to name, so the service's own level is all there is.
      const service = {
        table: "connection" as const,
        id: D_CONN,
        provider: "svdef-no-catalog",
      };
      expect(perm.toolClassesOf(service.provider).size).toBe(0);
      await writeDefault(service);
      expect(await read(service)).toEqual({
        ...oneLevel("allow"),
        ungranted: [],
      });
    });

    it("writing it again changes nothing, and it replaces what was set before", async () => {
      const service = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      const rowsFor = () =>
        db.policyRuleV2.count({
          where: {
            workspaceId: D_VAULT,
            status: "draft",
            source: "permission",
            targets: { some: { appConnectionId: D_CONN } },
          },
        });
      await writeDefault(service);
      const first = await read(service);
      const rows = await rowsFor();
      await writeDefault(service);
      expect(await read(service)).toEqual(first);
      expect(await rowsFor()).toBe(rows);

      // Something else is set on the service. The default puts it back
      // (sharing again starts at the default).
      await db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await perm.deleteServicePermissionsInTx(tx, D_VAULT, service);
        await perm.writeServicePermissionsInTx(
          tx,
          D_ORG,
          D_VAULT,
          service,
          { service: "never", tools: [] },
          D_USER,
        );
        await policy.publishDraftInTx(tx, scopeBase, D_USER);
      });
      expect((await read(service)).service).toBe("never");
      await writeDefault(service);
      expect(await read(service)).toEqual(first);
    });
  },
);
