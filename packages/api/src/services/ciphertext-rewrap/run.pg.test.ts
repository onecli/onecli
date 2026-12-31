import { createCipheriv, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import { CAN_SEAL } from "../../testing/crypto-stand-in.js";

/**
 * The whole re-encrypt pass on a seeded database, against real PostgreSQL
 * and the local key backend: after a run every value is in the current
 * format and opens to the same text, a second run writes nothing, a
 * stopped run goes on from where it stopped, and the dry run writes
 * nothing at all.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Run = typeof import("./run");
type Rows = typeof import("./rows");
type RewrapOptions = import("./run").RewrapOptions;
type CryptoService = import("../../lib/crypto-types").CryptoService;

const ORG_A = "crn-org-a";
const ORG_B = "crn-org-b";
const WS_A = "crn-ws-a";
const WS_B = "crn-ws-b";
const ORGS = [ORG_A, ORG_B];

const sealOld = (key: Buffer, plaintext: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  const body = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(":");
};

describe.skipIf(!PROOF_URL)("the re-encrypt pass, whole runs", () => {
  let db: Db;
  let run: Run;
  let cells: Rows["SHARED_CELLS"];
  let crypto: CryptoService;
  let key: Buffer;
  let owners: typeof import("../../lib/ciphertext-owners");

  /** Counts every call, so a test can prove nothing was opened or sealed. */
  let calls = 0;
  const counting = (): CryptoService => ({
    ...CAN_SEAL,
    encrypt: (plaintext, owner) => {
      calls += 1;
      return crypto.encrypt(plaintext, owner);
    },
    decrypt: (stored, owner) => {
      calls += 1;
      return crypto.decrypt(stored, owner);
    },
  });

  const options = (over: Partial<RewrapOptions> = {}): RewrapOptions => ({
    apply: true,
    crypto: counting(),
    keys: { local: true, envelope: false },
    cells: Object.values(cells),
    organizationIds: ORGS,
    batchSize: 2,
    pauseMs: 0,
    ...over,
  });

  const mine = {
    OR: [
      { organizationId: { in: ORGS } },
      { workspaceId: { in: [WS_A, WS_B] } },
    ],
  };

  const cleanup = async () => {
    await db.cryptoRewrapProgress.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    await db.secret.deleteMany({ where: mine });
    await db.appConnection.deleteMany({ where: mine });
    await db.appConfig.deleteMany({ where: mine });
    await db.vaultConnection.deleteMany({
      where: { workspaceId: { in: [WS_A, WS_B] } },
    });
    await db.workspace.deleteMany({ where: { id: { in: [WS_A, WS_B] } } });
    await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  };

  /** Every stored value of the seeded rows, with each row's version. */
  const snapshot = async () => ({
    secrets: await db.$queryRaw<unknown[]>`
      SELECT id, encrypted_value, xmin::text AS version FROM secrets
      WHERE id LIKE 'crn-%' ORDER BY id`,
    connections: await db.$queryRaw<unknown[]>`
      SELECT id, credentials, xmin::text AS version FROM app_connections
      WHERE id LIKE 'crn-%' ORDER BY id`,
    configs: await db.$queryRaw<unknown[]>`
      SELECT id, credentials, xmin::text AS version FROM app_configs
      WHERE id LIKE 'crn-%' ORDER BY id`,
    sources: await db.$queryRaw<unknown[]>`
      SELECT id, connection_data, xmin::text AS version FROM external_sources
      WHERE id LIKE 'crn-%' ORDER BY id`,
    progress: await db.cryptoRewrapProgress.findMany({
      where: { organizationId: { in: ORGS } },
      orderBy: [{ organizationId: "asc" }, { cellTable: "asc" }],
    }),
  });

  const secretRow = (
    id: string,
    scope: { workspaceId?: string; organizationId?: string },
    encryptedValue: string,
  ) => ({
    id,
    name: id,
    type: "generic",
    hostPattern: "api.example.invalid",
    scope: scope.workspaceId ? "workspace" : "organization",
    workspaceId: scope.workspaceId ?? null,
    organizationId: scope.organizationId ?? null,
    encryptedValue,
  });

  /** What each seeded secret must open to, by row id. */
  const plain = (id: string) => `value of ${id}`;

  const seed = async () => {
    const v2 = await import("../../lib/ciphertext-v2");
    const current = (id: string, org: string) =>
      v2.sealLocal(
        key,
        v2.localKeyId(key),
        plain(id),
        owners.ciphertextOwner("secret", org, id),
      );
    await db.secret.createMany({
      data: [
        // Organization A: five old values over three batches of two, and
        // one that is already current.
        secretRow(
          "crn-a-1",
          { workspaceId: WS_A },
          sealOld(key, plain("crn-a-1")),
        ),
        secretRow(
          "crn-a-2",
          { organizationId: ORG_A },
          sealOld(key, plain("crn-a-2")),
        ),
        secretRow("crn-a-3", { workspaceId: WS_A }, current("crn-a-3", ORG_A)),
        secretRow(
          "crn-a-4",
          { organizationId: ORG_A },
          sealOld(key, plain("crn-a-4")),
        ),
        secretRow(
          "crn-a-5",
          { workspaceId: WS_A },
          sealOld(key, plain("crn-a-5")),
        ),
        secretRow(
          "crn-a-6",
          { workspaceId: WS_A },
          sealOld(key, plain("crn-a-6")),
        ),
        // Organization B.
        secretRow(
          "crn-b-1",
          { workspaceId: WS_B },
          sealOld(key, plain("crn-b-1")),
        ),
        secretRow(
          "crn-b-2",
          { organizationId: ORG_B },
          sealOld(key, plain("crn-b-2")),
        ),
      ],
    });
    await db.appConfig.create({
      data: {
        id: "crn-config-a",
        provider: "github",
        scope: "organization",
        organizationId: ORG_A,
        credentials: sealOld(key, plain("crn-config-a")),
      },
    });
    await db.appConnection.create({
      data: {
        id: "crn-conn-a",
        provider: "pagerduty",
        scope: "workspace",
        workspaceId: WS_A,
        credentials: sealOld(key, plain("crn-conn-a")),
      },
    });
  };

  const SECRET_IDS = [
    "crn-a-1",
    "crn-a-2",
    "crn-a-3",
    "crn-a-4",
    "crn-a-5",
    "crn-a-6",
    "crn-b-1",
    "crn-b-2",
  ];
  const orgOf = (id: string) => (id.startsWith("crn-a") ? ORG_A : ORG_B);

  const expectEverySecretCurrent = async () => {
    for (const id of SECRET_IDS) {
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.encryptedValue).toMatch(/^v2\./);
      expect(
        await crypto.decrypt(
          row.encryptedValue ?? "",
          owners.ciphertextOwner("secret", orgOf(id), id),
        ),
      ).toBe(plain(id));
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
    key = Buffer.from(process.env.SECRET_ENCRYPTION_KEY, "base64");
    ({ db } = await import("@onecli/db"));
    ({ cryptoService: crypto } = await import("../../lib/crypto"));
    run = await import("./run");
    cells = (await import("./rows")).SHARED_CELLS;
    owners = await import("../../lib/ciphertext-owners");
  });

  beforeEach(async () => {
    await cleanup();
    await db.organization.createMany({
      data: ORGS.map((id) => ({ id, name: id, slug: id })),
    });
    await db.workspace.createMany({
      data: [
        { id: WS_A, name: WS_A, organizationId: ORG_A },
        { id: WS_B, name: WS_B, organizationId: ORG_B },
      ],
    });
    await seed();
    calls = 0;
  });

  afterAll(async () => {
    await cleanup();
  });

  it("rewrites every old value, and each opens to the same text for its owner", async () => {
    const summary = await run.runRewrap(
      options({ include: new Set(["app_connections"]) }),
    );
    await expectEverySecretCurrent();
    const config = await db.appConfig.findUniqueOrThrow({
      where: { id: "crn-config-a" },
    });
    expect(
      await crypto.decrypt(
        config.credentials ?? "",
        owners.ciphertextOwner("appConfig", ORG_A, "crn-config-a"),
      ),
    ).toBe(plain("crn-config-a"));
    const conn = await db.appConnection.findUniqueOrThrow({
      where: { id: "crn-conn-a" },
    });
    expect(
      await crypto.decrypt(
        conn.credentials ?? "",
        owners.ciphertextOwner("appConnection", ORG_A, "crn-conn-a"),
      ),
    ).toBe(plain("crn-conn-a"));

    const secrets = summary.cells.find(
      (c) => c.label === "secrets.encrypted_value",
    );
    expect(secrets?.outcomes).toEqual({ rewritten: 7, current: 1 });
    expect(secrets?.after).toMatchObject({ v1Local: 0, v1Envelope: 0 });
    expect(summary.stopped).toBe(false);
    expect(run.exitCodeOf(summary)).toBe(0);
  });

  it("a second run opens nothing and writes no stored value", async () => {
    await run.runRewrap(options({ include: new Set(["app_connections"]) }));
    const before = await snapshot();
    calls = 0;
    const second = await run.runRewrap(
      options({ include: new Set(["app_connections"]) }),
    );
    expect(calls).toBe(0);
    // Its own progress rows are the one thing a second run writes. Every
    // row that holds a value is the same row version as before.
    const after = await snapshot();
    expect(after.secrets).toEqual(before.secrets);
    expect(after.connections).toEqual(before.connections);
    expect(after.configs).toEqual(before.configs);
    expect(after.sources).toEqual(before.sources);
    expect(
      second.cells.find((c) => c.label === "secrets.encrypted_value")?.outcomes,
    ).toEqual({ current: 8 });
    expect(run.exitCodeOf(second)).toBe(0);
  });

  it("with the progress table emptied, a second run still writes no value", async () => {
    await run.runRewrap(options({ include: new Set(["app_connections"]) }));
    await db.cryptoRewrapProgress.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    const before = await snapshot();
    calls = 0;
    await run.runRewrap(options({ include: new Set(["app_connections"]) }));
    expect(calls).toBe(0);
    const after = await snapshot();
    expect(after.secrets).toEqual(before.secrets);
    expect(after.connections).toEqual(before.connections);
    expect(after.configs).toEqual(before.configs);
  });

  it("a stopped run goes on from where it stopped", async () => {
    // Stop before the third batch of organization A's secrets.
    let batches = 0;
    const first = await run.runRewrap(
      options({ shouldStop: () => (batches += 1) > 2 }),
    );
    expect(first.stopped).toBe(true);
    expect(run.exitCodeOf(first)).toBe(1);
    expect(run.summaryLines(first).at(-1)).toBe(
      "stopped before the end: run again to go on",
    );
    // Two batches of two are done: rows 1 to 4. The rest are untouched.
    const position = await db.cryptoRewrapProgress.findUniqueOrThrow({
      where: {
        organizationId_cellTable_cellColumn: {
          organizationId: ORG_A,
          cellTable: "secrets",
          cellColumn: "encrypted_value",
        },
      },
    });
    expect(position).toMatchObject({ lastId: "crn-a-4", doneAt: null });
    for (const id of ["crn-a-5", "crn-a-6", "crn-b-1"]) {
      const row = await db.secret.findUniqueOrThrow({ where: { id } });
      expect(row.encryptedValue).not.toMatch(/^v2\./);
    }

    // The next run starts after row 4: it never reads rows 1 to 4 again.
    calls = 0;
    const second = await run.runRewrap(options());
    expect(second.stopped).toBe(false);
    const secrets = second.cells.find(
      (c) => c.label === "secrets.encrypted_value",
    );
    // Organization A: rows 5 and 6. Organization B: both rows.
    expect(secrets?.outcomes).toEqual({ rewritten: 4 });
    // Three calls a row: open, seal, open again. Plus the app config.
    expect(calls).toBe(5 * 3);
    await expectEverySecretCurrent();
    const done = await db.cryptoRewrapProgress.findUniqueOrThrow({
      where: {
        organizationId_cellTable_cellColumn: {
          organizationId: ORG_A,
          cellTable: "secrets",
          cellColumn: "encrypted_value",
        },
      },
    });
    expect(done.doneAt).not.toBeNull();
  });

  it("a finished walk starts again at the first row, so a new old value is found", async () => {
    await run.runRewrap(options());
    // After the run, a server still on the old write setting stores one.
    await db.secret.update({
      where: { id: "crn-a-1" },
      data: { encryptedValue: sealOld(key, plain("crn-a-1")) },
    });
    const again = await run.runRewrap(options());
    expect(
      again.cells.find((c) => c.label === "secrets.encrypted_value")?.outcomes,
    ).toEqual({ rewritten: 1, current: 7 });
    await expectEverySecretCurrent();
  });

  it("the dry run counts what a run would do, opens nothing and writes nothing", async () => {
    const before = await snapshot();
    const never: CryptoService = {
      ...CAN_SEAL,
      encrypt: () => Promise.reject(new Error("the dry run sealed")),
      decrypt: () => Promise.reject(new Error("the dry run opened")),
    };
    const summary = await run.runRewrap(
      options({ apply: false, crypto: never }),
    );
    expect(await snapshot()).toEqual(before);
    expect(before.progress).toEqual([]);

    const byLabel = Object.fromEntries(summary.cells.map((c) => [c.label, c]));
    expect(byLabel["secrets.encrypted_value"]?.outcomes).toEqual({
      "to-rewrite": 7,
      current: 1,
    });
    expect(byLabel["secrets.encrypted_value"]?.after).toMatchObject({
      v1Local: 7,
      v1Envelope: 0,
      unknown: 0,
    });
    expect(byLabel["app_configs.credentials"]?.outcomes).toEqual({
      "to-rewrite": 1,
    });
    expect(run.exitCodeOf(summary)).toBe(1);
    expect(run.summaryLines(summary)[0]).toBe(
      "re-encrypt pass, dry run, nothing written",
    );
  });

  it("the dry run names old values this backend has no key for, per table", async () => {
    // A backend with a key service and no local key: no run there can
    // ever rewrite these 3-part values.
    const summary = await run.runRewrap(
      options({ apply: false, keys: { local: false, envelope: true } }),
    );
    const lines = run.summaryLines(summary);
    const at = lines.indexOf("secrets.encrypted_value");
    expect(lines[at + 1]).toBe("  already current: 1");
    expect(lines[at + 2]).toBe("  old format this server has no key for: 7");
    expect(calls).toBe(0);
  });

  it("leaves app connections alone by default, says so, and exits 1", async () => {
    const before = (await snapshot()).connections;
    const summary = await run.runRewrap(options());
    expect((await snapshot()).connections).toEqual(before);
    const lines = run.summaryLines(summary);
    const at = lines.indexOf("app_connections.credentials");
    expect(lines[at + 1]).toBe("  skipped by setting: 1");
    expect(lines.at(-1)).toBe("not in the current format: 1");
    // Rows are left, so a deploy waiting on the exit code does not go on.
    expect(run.exitCodeOf(summary)).toBe(1);
  });

  it("rewrites the sealed JSON fields, each on its own line", async () => {
    await db.vaultConnection.createMany({
      data: [
        ["onepassword", { encrypted_service_account_token: "op token" }],
        ["bitwarden", { encrypted_access_token: "bw token" }],
      ].map(([provider, fields]) => ({
        id: `crn-source-${String(provider)}`,
        workspaceId: WS_A,
        provider: String(provider),
        status: "paired",
        connectionData: Object.fromEntries(
          Object.entries(fields ?? {}).map(([name, text]) => [
            name,
            sealOld(key, String(text)),
          ]),
        ),
      })),
    });
    const summary = await run.runRewrap(
      options({ include: new Set(["app_connections"]) }),
    );
    const lines = run.summaryLines(summary);
    for (const field of [
      "encrypted_service_account_token",
      "encrypted_access_token",
    ]) {
      const at = lines.indexOf(`vault_connections.connectionData.${field}`);
      expect(lines[at + 1]).toBe("  rewritten: 1");
    }
    expect(run.exitCodeOf(summary)).toBe(0);
  });

  it("a value that does not open is kept, counted as failed, and holds the exit code", async () => {
    const foreign = sealOld(randomBytes(32), "sealed under another key");
    await db.secret.update({
      where: { id: "crn-b-2" },
      data: { encryptedValue: foreign },
    });
    const summary = await run.runRewrap(
      options({ include: new Set(["app_connections"]) }),
    );
    const row = await db.secret.findUniqueOrThrow({ where: { id: "crn-b-2" } });
    expect(row.encryptedValue).toBe(foreign);
    expect(
      summary.cells.find((c) => c.label === "secrets.encrypted_value")
        ?.outcomes,
    ).toEqual({ rewritten: 6, current: 1, failed: 1 });
    expect(run.exitCodeOf(summary)).toBe(1);
    // What the command says on the error stream for this run.
    expect(run.failedLine(summary)).toBe("failed, kept: 1");
  });

  it("a database error on one row fails that row and the run goes on", async () => {
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION crn_reject_one() RETURNS trigger AS $$
      BEGIN
        IF NEW.id = 'crn-a-4' THEN
          RAISE EXCEPTION 'crn: write rejected';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER crn_reject_one BEFORE UPDATE ON secrets
       FOR EACH ROW EXECUTE FUNCTION crn_reject_one()`,
    );
    try {
      const summary = await run.runRewrap(
        options({ include: new Set(["app_connections"]) }),
      );
      const row = await db.secret.findUniqueOrThrow({
        where: { id: "crn-a-4" },
      });
      expect(row.encryptedValue).not.toMatch(/^v2\./);
      expect(
        summary.cells.find((c) => c.label === "secrets.encrypted_value")
          ?.outcomes,
      ).toEqual({ rewritten: 6, current: 1, failed: 1 });
      // Organization B comes after the failed row and is still rewritten.
      const b = await db.secret.findUniqueOrThrow({ where: { id: "crn-b-2" } });
      expect(b.encryptedValue).toMatch(/^v2\./);
      expect(run.exitCodeOf(summary)).toBe(1);
      expect(run.failedLine(summary)).toBe("failed, kept: 1");
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER crn_reject_one ON secrets");
      await db.$executeRawUnsafe("DROP FUNCTION crn_reject_one()");
    }
  });

  it("the report holds counts only: no value, no row id, no plain text", async () => {
    const before = await snapshot();
    const dry = run.summaryLines(
      await run.runRewrap(options({ apply: false })),
    );
    const real = run.summaryLines(
      await run.runRewrap(options({ include: new Set(["app_connections"]) })),
    );
    const after = await snapshot();
    const text = [...dry, ...real, JSON.stringify(dry)].join("\n");
    for (const id of [...SECRET_IDS, "crn-config-a", "crn-conn-a"]) {
      expect(text).not.toContain(id);
      expect(text).not.toContain(plain(id));
    }
    for (const shot of [before, after]) {
      for (const row of shot.secrets as { encrypted_value: string }[]) {
        expect(text).not.toContain(row.encrypted_value);
        // Not even the body of a current value.
        expect(text).not.toContain(row.encrypted_value.split(".").at(-1));
      }
    }
    expect(text).not.toContain(ORG_A);
    expect(text).not.toContain(key.toString("base64"));
  });
});
