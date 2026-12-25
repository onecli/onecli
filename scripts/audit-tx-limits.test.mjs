// An audited write runs in one transaction with its audit row
// (`withAuditTx`), under Prisma's default limit of five seconds. Two kinds
// of write publish a vault's whole draft, so their work grows with the
// vault: a person's grant write and the "Always allow" click. Only those
// pass longer limits, and only the vault policy transaction's own
// (`VAULT_POLICY_TX_OPTIONS`).
//
// This test holds that list. A long limit on an audited write keeps a
// database connection and the vault's lock for as long as it runs, so a new
// one is a decision, not a default: add the call here with its reason.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import ts from "typescript";

const ROOT = join(new URL(".", import.meta.url).pathname, "..");

const CALL = "withAuditTx";
const LIMITS = "VAULT_POLICY_TX_OPTIONS";

/** File → how many of its audited writes pass the vault policy limits. */
const LONG = {
  // The click, on the vault's record.
  "packages/api/src/services/always-allow-service.ts": 1,
  // A new key in a vault (`POST /v2/vaults/{id}/services`): it writes the
  // key's permission and publishes the vault's draft, as it did before
  // its audit row joined the transaction.
  "packages/api/src/services/service-service.ts": 1,
  // A remote MCP server's sign-in callback: a new service, with the same
  // permission write and publish as a new key. Its OAuth code is already
  // spent when the write runs, so a timeout there loses the sign-in.
  "packages/api/src/routes/remote-mcp.ts": 1,
};

const sources = () =>
  execFileSync(
    "git",
    [
      "ls-files",
      "--",
      "packages/*.ts",
      "packages/*.tsx",
      "apps/*.ts",
      "apps/*.tsx",
    ],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean)
    .filter((f) => !/\.test\.tsx?$/.test(f) && !f.endsWith(".d.ts"));

/** Every call of the audited transaction in one file: its extra arguments. */
const callsIn = (file) => {
  const text = readFileSync(join(ROOT, file), "utf8");
  if (!text.includes(CALL)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (name === CALL) {
        calls.push(node.arguments.slice(2).map((a) => a.getText(source)));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
};

test("only the listed audited writes pass transaction limits, and only the vault policy's", () => {
  const found = {};
  let total = 0;
  for (const file of sources()) {
    for (const extra of callsIn(file)) {
      total += 1;
      if (extra.length === 0) continue;
      assert.deepEqual(
        extra,
        [LIMITS],
        `${file}: an audited write may pass ${LIMITS} and nothing else`,
      );
      found[file] = (found[file] ?? 0) + 1;
    }
  }
  assert.deepEqual(found, LONG);
  // The scan sees the calls at all (a renamed wrapper would pass it empty).
  assert.ok(total > Object.values(LONG).reduce((a, b) => a + b, 0));
});
