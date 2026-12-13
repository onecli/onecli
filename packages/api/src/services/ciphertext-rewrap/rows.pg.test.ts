import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The reads of the re-encrypt pass against real PostgreSQL: each batch
 * holds one organization's rows and no other's, the walk reaches every row
 * once, and the count per format is exact and writes nothing.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Rows = typeof import("./rows");
type RewrapCell = import("./rows").RewrapCell;

const ORG_A = "crr-org-a";
const ORG_B = "crr-org-b";
const WS_A = "crr-ws-a";
const WS_B = "crr-ws-b";
const KEY = randomBytes(32);

const b64 = (bytes: number) => randomBytes(bytes).toString("base64");
const oldLocal = () => [b64(12), b64(16), b64(40)].join(":");
const oldEnvelope = () => [b64(184), b64(12), b64(16), b64(40)].join(":");

describe.skipIf(!PROOF_URL)("the reads of the re-encrypt pass", () => {
  let db: Db;
  let rows: Rows;
  let cells: Rows["SHARED_CELLS"];
  let keyId: string;
  let sealed: (rowId: string) => string;

  const cleanup = async () => {
    const mine = {
      OR: [
        { organizationId: { in: [ORG_A, ORG_B] } },
        { workspaceId: { in: [WS_A, WS_B] } },
        { id: { startsWith: "crr-" } },
      ],
    };
    await db.secret.deleteMany({ where: mine });
    await db.appConnection.deleteMany({ where: mine });
    await db.appConfig.deleteMany({ where: mine });
    await db.vaultConnection.deleteMany({
      where: { workspaceId: { in: [WS_A, WS_B] } },
    });
    await db.cliAuthSession.deleteMany({
      where: { code: { startsWith: "crr-" } },
    });
    await db.workspace.deleteMany({ where: { id: { in: [WS_A, WS_B] } } });
    await db.organization.deleteMany({
      where: { id: { in: [ORG_A, ORG_B] } },
    });
  };

  const secret = (
    id: string,
    scope: { workspaceId?: string; organizationId?: string },
    encryptedValue: string | null,
  ) =>
    db.secret.create({
      data: {
        id,
        name: id,
        type: "generic",
        hostPattern: "api.example.invalid",
        scope: scope.workspaceId ? "workspace" : "organization",
        workspaceId: scope.workspaceId ?? null,
        organizationId: scope.organizationId ?? null,
        encryptedValue,
      },
    });

  /** Walk one cell of one organization to its end, two rows at a time. */
  const walk = async (
    cell: RewrapCell,
    organizationId: string,
  ): Promise<string[]> => {
    const ids: string[] = [];
    let afterId = "";
    for (;;) {
      const batch = await rows.readBatch(db, cell, organizationId, afterId, 2);
      ids.push(...batch.map((r) => r.id));
      const last = batch.at(-1);
      if (!last || batch.length < 2) return ids;
      afterId = last.id;
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    ({ db } = await import("@onecli/db"));
    rows = await import("./rows");
    cells = rows.SHARED_CELLS;
    const v2 = await import("../../lib/ciphertext-v2");
    keyId = v2.localKeyId(KEY);
    sealed = (rowId) =>
      v2.sealLocal(KEY, keyId, "a value", {
        orgId: ORG_A,
        table: "secrets",
        rowId,
        column: "encrypted_value",
      });

    await cleanup();
    await db.organization.createMany({
      data: [ORG_A, ORG_B].map((id) => ({ id, name: id, slug: id })),
    });
    await db.workspace.createMany({
      data: [
        { id: WS_A, name: WS_A, organizationId: ORG_A },
        { id: WS_B, name: WS_B, organizationId: ORG_B },
      ],
    });

    // Organization A: workspace rows (no organization id of their own) and
    // organization rows, in every format.
    await secret("crr-a-1", { workspaceId: WS_A }, sealed("crr-a-1"));
    await secret("crr-a-2", { workspaceId: WS_A }, oldLocal());
    await secret("crr-a-3", { organizationId: ORG_A }, oldEnvelope());
    await secret("crr-a-4", { organizationId: ORG_A }, "not a stored value");
    await secret("crr-a-5", { organizationId: ORG_A }, oldLocal());
    // No value: never read.
    await secret("crr-a-6", { workspaceId: WS_A }, null);
    // Organization B: the same shapes, which A's reads must never return.
    await secret("crr-b-1", { workspaceId: WS_B }, oldLocal());
    await secret("crr-b-2", { organizationId: ORG_B }, oldLocal());

    await db.appConnection.createMany({
      data: [
        {
          id: "crr-conn-a-1",
          provider: "pagerduty",
          scope: "workspace",
          workspaceId: WS_A,
          credentials: oldLocal(),
        },
        {
          id: "crr-conn-a-2",
          provider: "pagerduty",
          scope: "organization",
          organizationId: ORG_A,
          credentials: sealed("crr-conn-a-2"),
        },
        {
          id: "crr-conn-b-1",
          provider: "pagerduty",
          scope: "workspace",
          workspaceId: WS_B,
          credentials: oldLocal(),
        },
      ],
    });
    await db.appConfig.createMany({
      data: [
        {
          id: "crr-config-a-1",
          provider: "github",
          scope: "workspace",
          workspaceId: WS_A,
          credentials: oldEnvelope(),
        },
        {
          id: "crr-config-b-1",
          provider: "github",
          scope: "organization",
          organizationId: ORG_B,
          credentials: oldLocal(),
        },
      ],
    });
    // The sealed fields inside a JSON column, owned through the workspace.
    await db.vaultConnection.createMany({
      data: [
        {
          id: "crr-bw-a",
          workspaceId: WS_A,
          provider: "bitwarden",
          status: "paired",
          connectionData: { encrypted: oldLocal() },
        },
        {
          id: "crr-op-a",
          workspaceId: WS_A,
          provider: "onepassword",
          status: "paired",
          connectionData: {
            encrypted_service_account_token: oldEnvelope(),
            other: "kept",
          },
        },
        {
          id: "crr-bw-b",
          workspaceId: WS_B,
          provider: "bitwarden",
          status: "paired",
          // From before these were sealed: no sealed field at all.
          connectionData: { key_data: "plain" },
        },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
  });

  it("walks every row of an organization once, in id order", async () => {
    // Workspace rows and organization rows of the same organization.
    expect(await walk(cells.secret, ORG_A)).toEqual([
      "crr-a-1",
      "crr-a-2",
      "crr-a-3",
      "crr-a-4",
      "crr-a-5",
    ]);
    expect(await walk(cells.appConnection, ORG_A)).toEqual([
      "crr-conn-a-1",
      "crr-conn-a-2",
    ]);
    expect(await walk(cells.appConfig, ORG_A)).toEqual(["crr-config-a-1"]);
  });

  it("never returns another organization's row", async () => {
    expect(await walk(cells.secret, ORG_B)).toEqual(["crr-b-1", "crr-b-2"]);
    expect(await walk(cells.appConnection, ORG_B)).toEqual(["crr-conn-b-1"]);
    expect(await walk(cells.appConfig, ORG_B)).toEqual(["crr-config-b-1"]);
    expect(await walk(cells.secret, "crr-org-that-does-not-exist")).toEqual([]);
  });

  it("reads a sealed field inside JSON through the row's workspace", async () => {
    expect(await walk(cells.bitwardenPairing, ORG_A)).toEqual(["crr-bw-a"]);
    expect(await walk(cells.onepasswordToken, ORG_A)).toEqual(["crr-op-a"]);
    // A row with no sealed field holds no value of the cell.
    expect(await walk(cells.bitwardenPairing, ORG_B)).toEqual([]);
    expect(await walk(cells.onepasswordToken, ORG_B)).toEqual([]);
    const [row] = await rows.readBatch(db, cells.bitwardenPairing, ORG_A, "");
    expect(row?.stored.split(":")).toHaveLength(3);
  });

  it("gives a row to the organization its value is sealed for", async () => {
    // A workspace row that also holds an organization id belongs to that
    // organization: the same answer as `ownerOrgId`, which seals by it.
    const { ownerOrgId } = await import("../../lib/ciphertext-owners");
    const odd = await db.secret.create({
      data: {
        id: "crr-odd",
        name: "crr-odd",
        type: "generic",
        hostPattern: "api.example.invalid",
        scope: "workspace",
        workspaceId: WS_A,
        organizationId: ORG_B,
        encryptedValue: oldLocal(),
      },
    });
    try {
      expect(await ownerOrgId(odd)).toBe(ORG_B);
      expect(await walk(cells.secret, ORG_B)).toContain("crr-odd");
      expect(await walk(cells.secret, ORG_A)).not.toContain("crr-odd");
    } finally {
      await db.secret.delete({ where: { id: "crr-odd" } });
    }
  });

  it("counts each format exactly, per cell", async () => {
    expect(await rows.countCell(db, cells.secret, [ORG_A], 2)).toMatchObject({
      v2: { [keyId]: 1 },
      v1Local: 2,
      v1Envelope: 1,
      unknown: 1,
    });
    expect(
      await rows.countCell(db, cells.appConnection, [ORG_A], 2),
    ).toMatchObject({ v2: { [keyId]: 1 }, v1Local: 1, v1Envelope: 0 });
    expect(await rows.countCell(db, cells.appConfig, [ORG_A], 2)).toMatchObject(
      { v2: {}, v1Local: 0, v1Envelope: 1, unknown: 0 },
    );
    expect(
      await rows.countCell(db, cells.onepasswordToken, [ORG_A], 2),
    ).toMatchObject({ v1Local: 0, v1Envelope: 1 });
    // Both organizations: B's rows are added, nothing is counted twice.
    const both = await rows.countCell(db, cells.secret, [ORG_A, ORG_B], 2);
    expect(both.v1Local).toBe(4);
  });

  it("counts an old value with no organization, and no walk reads it", async () => {
    const before = await rows.countUnowned(db, cells.secret);
    const stray = (id: string, encryptedValue: string) =>
      db.secret.create({
        data: {
          id,
          name: id,
          type: "generic",
          hostPattern: "api.example.invalid",
          scope: "workspace",
          encryptedValue,
        },
      });
    await stray("crr-unowned", oldLocal());
    // A current value needs no rewrite wherever its row is: not counted.
    await stray("crr-unowned-current", sealed("crr-unowned-current"));
    try {
      expect(await rows.countUnowned(db, cells.secret)).toBe(before + 1);
      expect(await walk(cells.secret, ORG_A)).not.toContain("crr-unowned");
      expect(await walk(cells.secret, ORG_B)).not.toContain("crr-unowned");
    } finally {
      await db.secret.deleteMany({
        where: { id: { in: ["crr-unowned", "crr-unowned-current"] } },
      });
    }
  });

  it("counts the short-lived sign-in sessions apart", async () => {
    const before = await rows.countShortLived(db);
    await db.cliAuthSession.create({
      data: {
        code: "crr-session",
        expiresAt: new Date(Date.now() + 60_000),
        keyCiphertext: oldLocal(),
      },
    });
    const after = await rows.countShortLived(db);
    expect(after.v1Local).toBe(before.v1Local + 1);
  });

  it("the count runs in a transaction that may not write", async () => {
    // PostgreSQL refuses any write in a read-only transaction, so a count
    // that finishes here wrote nothing.
    const counts = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return rows.countCell(tx, cells.secret, [ORG_A, ORG_B], 2);
    });
    expect(counts.v1Local).toBe(4);
    // The control: the same transaction does refuse a write.
    await expect(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw`UPDATE secrets SET name = name WHERE id = 'crr-a-1'`;
      }),
    ).rejects.toThrow(/read-only/);
  });

  it("the count holds no value and no row id", async () => {
    const text = JSON.stringify(
      await rows.countCell(db, cells.secret, [ORG_A, ORG_B]),
    );
    const stored = await db.secret.findMany({
      where: { id: { startsWith: "crr-" }, encryptedValue: { not: null } },
      select: { id: true, encryptedValue: true },
    });
    expect(stored.length).toBeGreaterThan(0);
    for (const row of stored) {
      expect(text).not.toContain(row.id);
      expect(text).not.toContain(row.encryptedValue ?? "never");
    }
  });

  it("refuses a cell whose names are not plain", () => {
    expect(() =>
      rows.sqlOf({ ...cells.secret, liveTable: 'secrets"; DROP TABLE x; --' }),
    ).toThrow(/names a table or column badly/);
    expect(() =>
      rows.sqlOf({ ...cells.bitwardenPairing, jsonField: "a'b" }),
    ).toThrow(/names a table or column badly/);
  });
});
