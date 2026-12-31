import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * Key rotation through the re-encrypt pass, against real PostgreSQL and
 * the local key backend. The server runs
 * with a new `SECRET_ENCRYPTION_KEY` and the earlier one listed in
 * `SECRET_ENCRYPTION_KEYS_OLD`. A run moves every value under the old key
 * to the new one, each opens to the same text, a second run writes
 * nothing, and a value under a key this server does not hold is kept and
 * holds the exit code.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Run = typeof import("./run");
type RewrapOptions = import("./run").RewrapOptions;
type CryptoService = import("../../lib/crypto-types").CryptoService;

const ORG = "krot-org";
const WS = "krot-ws";
const UNDER_OLD = ["krot-1", "krot-2", "krot-3"];
const UNDER_NEW = "krot-4";
const UNDER_GONE = "krot-5";

const plain = (id: string) => `value of ${id}`;

describe.skipIf(!PROOF_URL)(
  "the re-encrypt pass moves values to the current key",
  () => {
    let db: Db;
    let run: Run;
    let crypto: CryptoService;
    let cells: RewrapOptions["cells"];
    let owners: typeof import("../../lib/ciphertext-owners");
    let v2: typeof import("../../lib/ciphertext-v2");
    const newKey = randomBytes(32);
    const oldKey = randomBytes(32);
    /** A key this server never holds: removed before its values moved. */
    const goneKey = randomBytes(32);
    const saved = {
      key: process.env.SECRET_ENCRYPTION_KEY,
      old: process.env.SECRET_ENCRYPTION_KEYS_OLD,
    };

    const options = (over: Partial<RewrapOptions> = {}): RewrapOptions => ({
      apply: true,
      crypto,
      keys: { local: true, envelope: false },
      cells,
      organizationIds: [ORG],
      batchSize: 2,
      pauseMs: 0,
      ...over,
    });

    const sealUnder = (key: Buffer, id: string) =>
      v2.sealLocal(
        key,
        v2.localKeyId(key),
        plain(id),
        owners.ciphertextOwner("secret", ORG, id),
      );

    const secretRow = (id: string, encryptedValue: string) => ({
      id,
      name: id,
      type: "generic",
      hostPattern: "api.example.invalid",
      scope: "workspace",
      workspaceId: WS,
      encryptedValue,
    });

    const cleanup = async () => {
      await db.cryptoRewrapProgress.deleteMany({
        where: { organizationId: ORG },
      });
      await db.secret.deleteMany({ where: { workspaceId: WS } });
      await db.vaultConnection.deleteMany({
        where: { workspace: { organizationId: ORG } },
      });
      await db.workspace.deleteMany({ where: { organizationId: ORG } });
      await db.organization.deleteMany({ where: { id: ORG } });
    };

    const stored = async (id: string) =>
      (await db.secret.findUniqueOrThrow({ where: { id } })).encryptedValue ??
      "";

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // Set before the crypto module loads: it reads both once.
      process.env.SECRET_ENCRYPTION_KEY = newKey.toString("base64");
      process.env.SECRET_ENCRYPTION_KEYS_OLD = oldKey.toString("base64");
      ({ db } = await import("@onecli/db"));
      ({ cryptoService: crypto } = await import("../../lib/crypto"));
      run = await import("./run");
      const rows = await import("./rows");
      cells = [rows.SHARED_CELLS.secret];
      owners = await import("../../lib/ciphertext-owners");
      v2 = await import("../../lib/ciphertext-v2");
    });

    beforeEach(async () => {
      await cleanup();
      await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
      await db.workspace.create({
        data: { id: WS, name: WS, organizationId: ORG },
      });
      await db.secret.createMany({
        data: [
          ...UNDER_OLD.map((id) => secretRow(id, sealUnder(oldKey, id))),
          secretRow(UNDER_NEW, sealUnder(newKey, UNDER_NEW)),
        ],
      });
    });

    afterAll(async () => {
      await cleanup();
      for (const [name, value] of [
        ["SECRET_ENCRYPTION_KEY", saved.key],
        ["SECRET_ENCRYPTION_KEYS_OLD", saved.old],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it("rewrites every value under the old key to the current key, opening to the same text", async () => {
      const newId = v2.localKeyId(newKey);
      const before = await stored(UNDER_NEW);
      const summary = await run.runRewrap(options());

      for (const id of [...UNDER_OLD, UNDER_NEW]) {
        const value = await stored(id);
        expect(v2.parseV2(value).keyId).toBe(newId);
        expect(
          await crypto.decrypt(
            value,
            owners.ciphertextOwner("secret", ORG, id),
          ),
        ).toBe(plain(id));
      }
      // The value already under the current key was not touched.
      expect(await stored(UNDER_NEW)).toBe(before);

      const [cell] = summary.cells;
      expect(cell?.outcomes).toEqual({ rewritten: 3, current: 1 });
      expect(cell?.after?.v2).toEqual({ [newId]: 4 });
      expect(run.exitCodeOf(summary)).toBe(0);

      const lines = run.summaryLines(summary);
      expect(lines).toContain("under an older key, over every table: 0");
      expect(lines).toContain("old 3-part format left, over every table: 0");
      // It rewrote rows, so it says how long to wait before removing a key.
      expect(lines).toContain(run.CACHE_WAIT_LINE);
    });

    it("a second run writes nothing, and a clean run with nothing rewritten has no wait line", async () => {
      await run.runRewrap(options());
      const before = await Promise.all(
        [...UNDER_OLD, UNDER_NEW].map((id) => stored(id)),
      );
      const second = await run.runRewrap(options());
      const after = await Promise.all(
        [...UNDER_OLD, UNDER_NEW].map((id) => stored(id)),
      );
      expect(after).toEqual(before);
      expect(second.cells[0]?.outcomes).toEqual({ current: 4 });
      expect(run.exitCodeOf(second)).toBe(0);
      expect(run.summaryLines(second)).not.toContain(run.CACHE_WAIT_LINE);
    });

    it("the dry run counts values under the old key as to rewrite, and writes nothing", async () => {
      const before = await Promise.all(UNDER_OLD.map((id) => stored(id)));
      const dry = await run.runRewrap(options({ apply: false }));
      expect(dry.cells[0]?.outcomes).toEqual({ "to-rewrite": 3, current: 1 });
      expect(await Promise.all(UNDER_OLD.map((id) => stored(id)))).toEqual(
        before,
      );
      const oldId = v2.localKeyId(oldKey);
      const lines = run.summaryLines(dry);
      expect(lines).toContain(`  now, current format, older key ${oldId}: 3`);
      expect(lines).toContain("under an older key, over every table: 3");
      expect(run.exitCodeOf(dry)).toBe(1);
    });

    it("keeps a value under a key this server does not hold, and it holds the exit code", async () => {
      await db.secret.create({
        data: secretRow(UNDER_GONE, sealUnder(goneKey, UNDER_GONE)),
      });
      const kept = await stored(UNDER_GONE);
      const summary = await run.runRewrap(options());
      expect(await stored(UNDER_GONE)).toBe(kept);
      expect(summary.cells[0]?.outcomes).toEqual({
        rewritten: 3,
        current: 1,
        "no-key-here": 1,
      });
      expect(run.exitCodeOf(summary)).toBe(1);
      const lines = run.summaryLines(summary);
      expect(lines).toContain("under an older key, over every table: 1");
      expect(lines).toContain(run.CACHE_WAIT_LINE);
    });

    it("counts old 3-part values left, which this pass still moves to the current key", async () => {
      // A 3-part value under the current key: it opens, and is rewritten.
      const { createCipheriv } = await import("node:crypto");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", newKey, iv, {
        authTagLength: 16,
      });
      const body = Buffer.concat([
        cipher.update(plain("krot-6"), "utf8"),
        cipher.final(),
      ]);
      const threePart = [iv, cipher.getAuthTag(), body]
        .map((part) => part.toString("base64"))
        .join(":");
      await db.secret.create({ data: secretRow("krot-6", threePart) });
      const dry = run.summaryLines(
        await run.runRewrap(options({ apply: false })),
      );
      expect(dry).toContain("old 3-part format left, over every table: 1");
      const real = run.summaryLines(await run.runRewrap(options()));
      expect(real).toContain("old 3-part format left, over every table: 0");
    });

    it("a secret manager's token opens under the new key alone, and the run exits 0", async () => {
      const { SHARED_CELLS } = await import("./rows");
      const newId = v2.localKeyId(newKey);
      const tokens = [
        { provider: "onepassword", cell: SHARED_CELLS.onepasswordToken },
        { provider: "bitwarden", cell: SHARED_CELLS.bitwardenToken },
        // What a vault paired before access tokens still holds.
        { provider: "bitwarden", cell: SHARED_CELLS.bitwardenPairing },
      ].map((token, n) => ({
        ...token,
        id: `krot-source-${n}`,
        ws: `${WS}-${n}`,
      }));
      const ownerOf = ({ cell, id }: (typeof tokens)[number]) =>
        owners.ciphertextOwner(cell.owner, ORG, id);
      for (const token of tokens) {
        await db.workspace.create({
          data: { id: token.ws, name: token.ws, organizationId: ORG },
        });
        await db.vaultConnection.create({
          data: {
            id: token.id,
            workspaceId: token.ws,
            provider: token.provider,
            status: "paired",
            connectionData: {
              [token.cell.jsonField]: v2.sealLocal(
                oldKey,
                v2.localKeyId(oldKey),
                plain(token.id),
                ownerOf(token),
              ),
            },
          },
        });
      }

      const summary = await run.runRewrap(
        options({ cells: tokens.map(({ cell }) => cell) }),
      );
      expect(run.exitCodeOf(summary)).toBe(0);
      for (const token of tokens) {
        const row = await db.vaultConnection.findUniqueOrThrow({
          where: { id: token.id },
          select: { connectionData: true },
        });
        const data = z.record(z.string(), z.string()).parse(row.connectionData);
        const value = v2.parseV2(data[token.cell.jsonField] ?? "");
        expect(value.keyId).toBe(newId);
        // The new key is all it is opened with.
        expect(
          v2.openSealed(newKey, value.keyId, value.body, ownerOf(token)),
        ).toBe(plain(token.id));
      }
    });

    it("the report holds no key, in base64 or hex, and no value", async () => {
      const values = await Promise.all(UNDER_OLD.map((id) => stored(id)));
      const text = [
        ...run.summaryLines(await run.runRewrap(options({ apply: false }))),
        ...run.summaryLines(await run.runRewrap(options())),
      ].join("\n");
      for (const key of [newKey, oldKey]) {
        expect(text).not.toContain(key.toString("base64"));
        expect(text).not.toContain(key.toString("hex"));
      }
      for (const value of values) {
        expect(text).not.toContain(value.split(".").at(-1));
      }
    });
  },
);
