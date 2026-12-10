import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "./pg-proof.js";

/**
 * A stored value survives a change of its row's scope.
 *
 * A value is sealed for its key id, its organization, its table, its row
 * and its column. The scope (workspace or organization) is not one of them.
 * So a row that changes scope, keeping its id and staying in the same
 * organization, must still open with no reseal. Shared services rest on
 * that, and these cases prove it against real PostgreSQL, once for each
 * key backend (the caller installs the backend).
 *
 * The values are written by the API's own writers (`createSecret`,
 * `createConnection`) and opened the way its readers do: the owner is worked
 * out from the row as it is in the database NOW, with `scopedOwner`.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Providers = typeof import("../providers");
type Owners = typeof import("../lib/ciphertext-owners");
type CryptoService = import("../providers").CryptoService;

export interface ScopeChangeBackend {
  /** The key backend under test, ready to seal and open. */
  crypto: CryptoService;
  /** What a value this backend seals starts with: the format and key id. */
  sealedAs: RegExp;
  /** Undo whatever the backend's set-up installed. */
  tearDown?: () => void;
  /**
   * One more reader of an app connection, when the build has one: given the
   * organization, the row id and the provider, the opened credentials.
   */
  readConnection?: (
    organizationId: string,
    connectionId: string,
    provider: string,
  ) => Promise<Record<string, unknown>>;
}

const SECRET_VALUE = "sk-scope-change-secret-value";
const CONNECTION = { access_token: "scope-change-connection-token" };
const PROVIDER = "pagerduty";

/**
 * The three columns that differ between a workspace row and an organization
 * row. Nothing else has to change, on either table.
 */
const scopeColumns = (row: {
  scope: string;
  workspaceId: string | null;
  organizationId: string | null;
}) => ({
  scope: row.scope,
  workspaceId: row.workspaceId,
  organizationId: row.organizationId,
});

export const scopeChangeSuite = (
  backendName: string,
  prefix: string,
  setUp: () => Promise<ScopeChangeBackend>,
): void => {
  const ORG = `${prefix}org`;
  const OTHER_ORG = `${prefix}other-org`;
  const WS = `${prefix}ws`;

  let db: Db;
  let providers: Providers;
  let owners: Owners;
  let backend: ScopeChangeBackend;
  let secrets: typeof import("../services/secret-service");
  let connections: typeof import("../services/connection-service");

  const cleanup = async () => {
    const mine = {
      OR: [{ organizationId: { in: [ORG, OTHER_ORG] } }, { workspaceId: WS }],
    };
    await db.secret.deleteMany({ where: mine });
    await db.appConnection.deleteMany({ where: mine });
    await db.workspace.deleteMany({ where: { id: WS } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG, OTHER_ORG] } },
    });
  };

  const secretRow = (id: string) =>
    db.secret.findUniqueOrThrow({ where: { id } });
  const connectionRow = (id: string) =>
    db.appConnection.findUniqueOrThrow({ where: { id } });

  /** Open a secret as the API does: for the owner its row names today. */
  const openSecret = async (id: string): Promise<string> => {
    const row = await secretRow(id);
    return providers
      .getCrypto()
      .decrypt(
        row.encryptedValue ?? "",
        await owners.scopedOwner("secret", row, row.id),
      );
  };
  const openConnection = async (id: string): Promise<unknown> => {
    const row = await connectionRow(id);
    return JSON.parse(
      await providers
        .getCrypto()
        .decrypt(
          row.credentials ?? "",
          await owners.scopedOwner("appConnection", row, row.id),
        ),
    );
  };

  const newSecret = async (
    scope: { workspaceId: string } | { organizationId: string },
    name: string,
  ): Promise<string> => {
    const created = await secrets.createSecret(scope, {
      name: `${prefix}${name}`,
      type: "generic",
      value: SECRET_VALUE,
      hostPattern: "api.example.invalid",
      injectionConfig: { headerName: "x-scope-change" },
    });
    return created.id;
  };
  const newConnection = async (
    scope: { workspaceId: string } | { organizationId: string },
  ): Promise<string> =>
    (await connections.createConnection(scope, PROVIDER, CONNECTION)).id;

  // The scope change itself, in SQL, as a migration of the rows would
  // write it.
  const secretToOrganization = (id: string, org = ORG) =>
    db.$executeRaw`UPDATE secrets
      SET scope = 'organization', organization_id = ${org}, vault_id = NULL
      WHERE id = ${id}`;
  const secretToWorkspace = (id: string) =>
    db.$executeRaw`UPDATE secrets
      SET scope = 'workspace', vault_id = ${WS}, organization_id = NULL
      WHERE id = ${id}`;
  const connectionToOrganization = (id: string, org = ORG) =>
    db.$executeRaw`UPDATE app_connections
      SET scope = 'organization', organization_id = ${org}, vault_id = NULL
      WHERE id = ${id}`;
  const connectionToWorkspace = (id: string) =>
    db.$executeRaw`UPDATE app_connections
      SET scope = 'workspace', vault_id = ${WS}, organization_id = NULL
      WHERE id = ${id}`;

  describe.skipIf(!PROOF_URL)(
    `a stored value survives a scope change (${backendName})`,
    () => {
      beforeAll(async () => {
        process.env.DATABASE_URL = PROOF_URL;
        backend = await setUp();
        ({ db } = await import("@onecli/db"));
        providers = await import("../providers");
        owners = await import("../lib/ciphertext-owners");
        providers.initCrypto(backend.crypto);
        secrets = await import("../services/secret-service");
        connections = await import("../services/connection-service");

        await cleanup();
        await db.organization.createMany({
          data: [ORG, OTHER_ORG].map((id) => ({ id, name: id, slug: id })),
        });
        await db.workspace.create({
          data: { id: WS, name: WS, organizationId: ORG },
        });
      });

      afterAll(async () => {
        await cleanup();
        providers.initCrypto(null);
        backend.tearDown?.();
      });

      it("a secret sealed on a workspace row opens after the row becomes an organization row", async () => {
        const id = await newSecret({ workspaceId: WS }, "ws-to-org");
        const before = await secretRow(id);
        // The new format, from the backend under test, or there is no
        // binding to speak of.
        expect(before.encryptedValue).toMatch(backend.sealedAs);
        expect(scopeColumns(before)).toEqual({
          scope: "workspace",
          workspaceId: WS,
          organizationId: null,
        });
        const ownerBefore = await owners.scopedOwner("secret", before, id);
        expect(await openSecret(id)).toBe(SECRET_VALUE);

        expect(await secretToOrganization(id)).toBe(1);

        const after = await secretRow(id);
        expect(scopeColumns(after)).toEqual({
          scope: "organization",
          workspaceId: null,
          organizationId: ORG,
        });
        // The same shape the API's own writer gives an organization row.
        const native = await secretRow(
          await newSecret({ organizationId: ORG }, "native-org"),
        );
        expect(scopeColumns(after)).toEqual(scopeColumns(native));
        // Not resealed: the stored string is the one written at the start.
        expect(after.encryptedValue).toBe(before.encryptedValue);
        // The owner is the same before and after, which is why it opens.
        expect(await owners.scopedOwner("secret", after, id)).toEqual(
          ownerBefore,
        );
        expect(await openSecret(id)).toBe(SECRET_VALUE);
      });

      it("an app connection sealed on a workspace row opens after the row becomes an organization row", async () => {
        const id = await newConnection({ workspaceId: WS });
        const before = await connectionRow(id);
        expect(before.credentials).toMatch(backend.sealedAs);
        const ownerBefore = await owners.scopedOwner(
          "appConnection",
          before,
          id,
        );
        expect(await openConnection(id)).toEqual(CONNECTION);

        expect(await connectionToOrganization(id)).toBe(1);

        const after = await connectionRow(id);
        expect(scopeColumns(after)).toEqual({
          scope: "organization",
          workspaceId: null,
          organizationId: ORG,
        });
        const native = await connectionRow(
          await newConnection({ organizationId: ORG }),
        );
        expect(scopeColumns(after)).toEqual(scopeColumns(native));
        expect(after.credentials).toBe(before.credentials);
        expect(await owners.scopedOwner("appConnection", after, id)).toEqual(
          ownerBefore,
        );
        expect(await openConnection(id)).toEqual(CONNECTION);
        if (backend.readConnection) {
          expect(await backend.readConnection(ORG, id, PROVIDER)).toEqual(
            CONNECTION,
          );
        }
      });

      it("the API's own move of a connection to the organization writes those same three columns, and it opens", async () => {
        const id = await newConnection({ workspaceId: WS });
        const before = await connectionRow(id);

        await connections.promoteConnectionToOrganization(WS, ORG, id);

        const after = await connectionRow(id);
        expect(scopeColumns(after)).toEqual({
          scope: "organization",
          workspaceId: null,
          organizationId: ORG,
        });
        expect(after.credentials).toBe(before.credentials);
        expect(await openConnection(id)).toEqual(CONNECTION);
      });

      it("the other direction: an organization row that becomes a workspace row still opens", async () => {
        const secret = await newSecret({ organizationId: ORG }, "org-to-ws");
        const connection = await newConnection({ organizationId: ORG });
        const sealedSecret = (await secretRow(secret)).encryptedValue;
        const sealedConnection = (await connectionRow(connection)).credentials;
        expect(sealedSecret).toMatch(backend.sealedAs);
        expect(sealedConnection).toMatch(backend.sealedAs);

        expect(await secretToWorkspace(secret)).toBe(1);
        expect(await connectionToWorkspace(connection)).toBe(1);

        const workspaceShape = {
          scope: "workspace",
          workspaceId: WS,
          organizationId: null,
        };
        expect(scopeColumns(await secretRow(secret))).toEqual(workspaceShape);
        expect(scopeColumns(await connectionRow(connection))).toEqual(
          workspaceShape,
        );
        expect((await secretRow(secret)).encryptedValue).toBe(sealedSecret);
        expect((await connectionRow(connection)).credentials).toBe(
          sealedConnection,
        );
        expect(await openSecret(secret)).toBe(SECRET_VALUE);
        expect(await openConnection(connection)).toEqual(CONNECTION);
      });

      it("there and back again opens at every step", async () => {
        const id = await newSecret({ workspaceId: WS }, "round-trip");
        for (const move of [secretToOrganization, secretToWorkspace]) {
          await move(id);
          expect(await openSecret(id)).toBe(SECRET_VALUE);
        }
      });

      it("a workspace row may also hold its own organization's id, and still opens", async () => {
        // No database rule forbids it, on either table. No API writer makes
        // such a row, but a migration of the rows could pass through one.
        const secret = await newSecret({ workspaceId: WS }, "both-ids");
        const connection = await newConnection({ workspaceId: WS });
        await db.$executeRaw`UPDATE secrets SET organization_id = ${ORG} WHERE id = ${secret}`;
        await db.$executeRaw`UPDATE app_connections SET organization_id = ${ORG} WHERE id = ${connection}`;

        const both = {
          scope: "workspace",
          workspaceId: WS,
          organizationId: ORG,
        };
        expect(scopeColumns(await secretRow(secret))).toEqual(both);
        expect(scopeColumns(await connectionRow(connection))).toEqual(both);
        expect(await openSecret(secret)).toBe(SECRET_VALUE);
        expect(await openConnection(connection)).toEqual(CONNECTION);
      });

      describe("what does NOT survive (the binding is still there)", () => {
        it("a row handed to another organization's scope does not open", async () => {
          const secret = await newSecret({ workspaceId: WS }, "to-other-org");
          const connection = await newConnection({ workspaceId: WS });
          expect(await openSecret(secret)).toBe(SECRET_VALUE);

          await secretToOrganization(secret, OTHER_ORG);
          await connectionToOrganization(connection, OTHER_ORG);

          await expect(openSecret(secret)).rejects.toThrow();
          await expect(openConnection(connection)).rejects.toThrow();
        });

        it("a workspace row that holds ANOTHER organization's id does not open", async () => {
          // The API takes a row's own organization id before its
          // workspace's, so a wrong id there refuses the value. It fails
          // closed.
          const secret = await newSecret({ workspaceId: WS }, "wrong-org-id");
          await db.$executeRaw`UPDATE secrets SET organization_id = ${OTHER_ORG} WHERE id = ${secret}`;
          await expect(openSecret(secret)).rejects.toThrow();
        });

        it("a value copied to another row of the same scope does not open", async () => {
          const from = await newSecret({ workspaceId: WS }, "copy-from");
          const to = await newSecret({ workspaceId: WS }, "copy-to");
          await db.$executeRaw`UPDATE secrets
            SET encrypted_value = (SELECT encrypted_value FROM secrets WHERE id = ${from})
            WHERE id = ${to}`;
          await expect(openSecret(to)).rejects.toThrow();
          expect(await openSecret(from)).toBe(SECRET_VALUE);
        });
      });
    },
  );
};
