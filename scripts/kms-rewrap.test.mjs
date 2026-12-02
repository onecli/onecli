import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// `scripts/` syncs to the OSS mirror; the ops tooling it exercises here does
// not. The suite is skipped there (the deploy-workflows suite's precedent),
// and the import is dynamic so the OSS repo never even resolves the missing
// file.
const CORE = new URL("../cloud-scripts/kms-rewrap-core.ts", import.meta.url);
const inCloudRepo = existsSync(fileURLToPath(CORE));
const core = inCloudRepo ? await import(CORE.href) : null;
const { CIPHERTEXT_COLUMNS, parseEnvelope, rewrapColumn, withDataKey } =
  core ?? {};
const opts = { skip: !inCloudRepo };

// A fake KMS that models what the re-wrap depends on: a wrapped data key
// records WHICH key and WHICH context wrapped it; Decrypt pinned to a KeyId
// fails with IncorrectKeyException when another key wrapped it, and with
// InvalidCiphertextException when the context differs; ReEncrypt verifies
// the source pair and emits a blob under the destination pair. The "data
// key" itself is an opaque token that must survive the round trip.
const fakeKms = () => {
  const calls = [];
  const edk = (key, context, dk) =>
    Buffer.from(JSON.stringify({ key, context, dk }));
  const open = (blob) => JSON.parse(Buffer.from(blob).toString());
  const err = (name) => Object.assign(new Error(name), { name });
  class DecryptCommand {
    constructor(input) {
      this.input = input;
    }
  }
  class ReEncryptCommand {
    constructor(input) {
      this.input = input;
    }
  }
  return {
    calls,
    edk,
    DecryptCommand,
    ReEncryptCommand,
    async send(command) {
      calls.push(command.constructor.name);
      const inp = command.input;
      const w = open(inp.CiphertextBlob);
      if (command instanceof DecryptCommand) {
        if (inp.KeyId && inp.KeyId !== w.key)
          throw err("IncorrectKeyException");
        if (inp.EncryptionContext?.purpose !== w.context)
          throw err("InvalidCiphertextException");
        return { Plaintext: Buffer.from(w.dk) };
      }
      if (command instanceof ReEncryptCommand) {
        if (inp.SourceKeyId !== w.key) throw err("IncorrectKeyException");
        if (inp.SourceEncryptionContext?.purpose !== w.context)
          throw err("InvalidCiphertextException");
        return {
          CiphertextBlob: edk(
            inp.DestinationKeyId,
            inp.DestinationEncryptionContext.purpose,
            w.dk,
          ),
        };
      }
      throw new Error("unknown command");
    },
  };
};

// An in-memory table with keyset pagination and compare-and-set writes, the
// two operations the real adapter does against Postgres.
const fakeSql = (rows) => {
  const table = new Map(rows.map((r) => [r.id, r.value]));
  const writes = [];
  return {
    table,
    writes,
    async rows(_t, _c, afterId, limit) {
      return [...table.entries()]
        .filter(([id, v]) => v !== null && id > afterId)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .slice(0, limit)
        .map(([id, value]) => ({ id, value }));
    },
    async cas(_t, _c, id, oldValue, newValue) {
      if (table.get(id) !== oldValue) return false;
      table.set(id, newValue);
      writes.push(id);
      return true;
    },
  };
};

const SRC = "arn:src";
const DST = "arn:dst";
const CTX_SRC = "onecli-secret-encryption";
const CTX_DST = "other-secret-encryption";
const REST = "aXY=:dGFn:Y3Q="; // iv:tag:ct, opaque to the re-wrap

const envelope = (kms, key, context, dk) =>
  withDataKey(kms.edk(key, context, dk), REST);

const run = (kms, sql, over = {}) =>
  rewrapColumn({
    table: "secrets",
    column: "encrypted_value",
    kms,
    sql,
    sourceKey: SRC,
    destKey: DST,
    sourceContext: CTX_SRC,
    destContext: CTX_DST,
    batch: 2,
    ...over,
  });

test("parseEnvelope classifies the three shapes", opts, () => {
  assert.equal(parseEnvelope("a:b:c").kind, "legacy");
  assert.equal(parseEnvelope("a:b:c:d:e").kind, "invalid");
  assert.equal(parseEnvelope("a::c:d").kind, "invalid");
  assert.equal(parseEnvelope(null).kind, "invalid");
  const ok = parseEnvelope(`${Buffer.from("k").toString("base64")}:${REST}`);
  assert.equal(ok.kind, "kms");
  assert.equal(ok.rest, REST);
  assert.equal(ok.edk.toString(), "k");
});

test(
  "re-wraps every source-wrapped row, copying the payload verbatim",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, SRC, CTX_SRC, "dk-a") },
      { id: "b", value: envelope(kms, SRC, CTX_SRC, "dk-b") },
      { id: "c", value: envelope(kms, SRC, CTX_SRC, "dk-c") },
    ]);
    const t = await run(kms, sql);
    assert.deepEqual(t, {
      scanned: 3,
      rewrapped: 3,
      alreadyDest: 0,
      legacy: 0,
      invalid: 0,
      raced: 0,
    });
    assert.deepEqual(sql.writes, ["a", "b", "c"]);
    for (const [id, value] of sql.table) {
      const parsed = parseEnvelope(value);
      assert.equal(parsed.rest, REST, `${id}: payload untouched`);
      const w = JSON.parse(parsed.edk.toString());
      assert.equal(w.key, DST, `${id}: wrapped by dest`);
      assert.equal(w.context, CTX_DST, `${id}: dest context`);
      assert.equal(w.dk, `dk-${id}`, `${id}: same data key`);
    }
    // Pagination with batch=2 walked 3 rows: 2 pages of rows plus the empty tail.
  },
);

test(
  "is resumable: already-dest rows are skipped without a ReEncrypt",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, DST, CTX_DST, "dk-a") }, // done earlier
      { id: "b", value: envelope(kms, SRC, CTX_SRC, "dk-b") },
    ]);
    const t = await run(kms, sql);
    assert.deepEqual(t, {
      scanned: 2,
      rewrapped: 1,
      alreadyDest: 1,
      legacy: 0,
      invalid: 0,
      raced: 0,
    });
    assert.deepEqual(sql.writes, ["b"]);
    assert.equal(kms.calls.filter((c) => c === "ReEncryptCommand").length, 1);
    // A second run is a no-op.
    const again = await run(kms, sql);
    assert.deepEqual(again, {
      scanned: 2,
      rewrapped: 0,
      alreadyDest: 2,
      legacy: 0,
      invalid: 0,
      raced: 0,
    });
  },
);

test(
  "a row under the DEST key but the SOURCE context is NOT already-dest",
  opts,
  async () => {
    // Same key, wrong context = still unreadable by a dest-context reader.
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, DST, CTX_SRC, "dk-a") },
    ]);
    // Its source is the dest key here; tell the re-wrap so.
    const t = await run(kms, sql, { sourceKey: DST });
    assert.equal(t.alreadyDest, 0);
    assert.equal(t.rewrapped, 1);
    assert.equal(
      JSON.parse(parseEnvelope(sql.table.get("a")).edk.toString()).context,
      CTX_DST,
    );
  },
);

test(
  "legacy 3-part and unparseable rows are counted and left alone",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: "x:y:z" },
      { id: "b", value: "garbage" },
      { id: "c", value: envelope(kms, SRC, CTX_SRC, "dk-c") },
    ]);
    const logs = [];
    const t = await run(kms, sql, { log: (m) => logs.push(m) });
    assert.deepEqual(t, {
      scanned: 3,
      rewrapped: 1,
      alreadyDest: 0,
      legacy: 1,
      invalid: 1,
      raced: 0,
    });
    assert.equal(sql.table.get("a"), "x:y:z");
    assert.equal(sql.table.get("b"), "garbage");
    assert.equal(logs.length, 2);
    assert.equal(
      kms.calls.length,
      2,
      "one Decrypt probe + one ReEncrypt, nothing for the skips",
    );
  },
);

test(
  "dry-run plans and writes nothing, and never calls ReEncrypt",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, SRC, CTX_SRC, "dk-a") },
      { id: "b", value: envelope(kms, DST, CTX_DST, "dk-b") },
    ]);
    const before = new Map(sql.table);
    const t = await run(kms, sql, { dryRun: true });
    assert.deepEqual(t, {
      scanned: 2,
      rewrapped: 1,
      alreadyDest: 1,
      legacy: 0,
      invalid: 0,
      raced: 0,
    });
    assert.deepEqual(sql.writes, []);
    assert.deepEqual(sql.table, before);
    assert.ok(!kms.calls.includes("ReEncryptCommand"));
  },
);

test(
  "a row changed under us is left for the next run (compare-and-set)",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, SRC, CTX_SRC, "dk-a") },
    ]);
    // Simulate the app rotating the row between read and write.
    const rotated = envelope(kms, SRC, CTX_SRC, "dk-a-rotated");
    const origRows = sql.rows.bind(sql);
    sql.rows = async (...args) => {
      const rows = await origRows(...args);
      if (rows.length) sql.table.set("a", rotated);
      return rows;
    };
    const t = await run(kms, sql);
    assert.equal(t.raced, 1);
    assert.equal(t.rewrapped, 0);
    assert.equal(sql.table.get("a"), rotated, "the app's write wins");
  },
);

test(
  "an unexpected KMS failure propagates (never silently skipped)",
  opts,
  async () => {
    const kms = fakeKms();
    const sql = fakeSql([
      { id: "a", value: envelope(kms, SRC, CTX_SRC, "dk-a") },
    ]);
    kms.send = async () => {
      throw Object.assign(new Error("boom"), { name: "KMSInternalException" });
    };
    await assert.rejects(run(kms, sql), /boom/);
  },
);

test(
  "the ciphertext column list covers every encrypted column in the schema",
  opts,
  async () => {
    // Pinned by hand against schema.prisma: every column a CryptoService
    // writes. A new encrypted column that is not listed here would survive a
    // key move unreadable. Update both when adding one.
    const { readFileSync } = await import("node:fs");
    const schema = readFileSync(
      new URL("../packages/db/prisma/schema.prisma", import.meta.url),
      "utf8",
    );
    for (const { table, column } of CIPHERTEXT_COLUMNS) {
      assert.ok(schema.includes(`@@map("${table}")`), `table ${table} exists`);
      assert.ok(
        schema.includes(`@map("${column}")`) || column === "credentials",
        `column ${column} exists`,
      );
    }
    assert.equal(CIPHERTEXT_COLUMNS.length, 4);
  },
);
