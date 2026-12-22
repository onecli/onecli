// No personal data in the repo: every tracked file passes
// scripts/lib/sensitive-data.mjs, and its list of exceptions holds only what
// the tree still needs. Runs in `pnpm check` and in CI on every PR.
//
// The planted values below are built from parts at run time, so this file
// passes its own scan.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  findSensitive,
  formatFinding,
  scanFiles,
  trackedFiles,
  unusedAllowed,
} from "./lib/sensitive-data.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("./lib/sensitive-data.mjs", import.meta.url));

const at = (local, domain) => [local, domain].join("@");
const kinds = (text) => findSensitive(text).map((f) => f.kind);

test("no tracked file holds personal data", () => {
  const findings = scanFiles(ROOT, trackedFiles(ROOT));
  assert.deepEqual(
    findings.map(formatFinding),
    [],
    "Replace each value with a made-up one of the same shape (example.com, " +
      "a 555 number), or add it to ALLOWED in scripts/lib/sensitive-data.mjs " +
      "with the reason it is not personal.",
  );
});

test("every exception is still needed", (t) => {
  // Some exceptions are for files only the full checkout has, so a partial
  // copy cannot tell a stale entry from one it lacks the file for.
  if (!existsSync(`${ROOT}/plans`))
    return t.skip("needs the full checkout to tell");
  assert.deepEqual(unusedAllowed(ROOT, trackedFiles(ROOT)), []);
});

test("an email address on a real domain is found, a made-up one passes", () => {
  assert.deepEqual(kinds(`mail ${at("dana.levi", "bigco.io")} today`), [
    "email",
  ]);
  assert.deepEqual(kinds(`from ${at("pat", "gmail.com")}`), ["email"]);
  assert.deepEqual(kinds(at("Dana", "BigCo.IO")), ["email"]);
  for (const ok of [
    "dana@example.com",
    "ops@sub.example.org",
    "x@acme.io",
    "a@b.com",
    "user@corp.test",
    "bot@service.internal",
    "support@onecli.sh",
    "person@gmail.com",
    "@onecli/api",
    "react@19.0.0",
    "patches/@novnc__novnc@1.7.0.patch",
    "ssh-ed25519-cert-v01@openssh.com",
    "ops@example-company-domain.com",
    "postgres://user:pass@localhost:5432/db",
  ])
    assert.deepEqual(kinds(ok), [], ok);
});

test("a home folder is found, a generic one or a REST path passes", () => {
  assert.deepEqual(kinds(["", "Users", "pat", "code", "x"].join("/")), [
    "home",
  ]);
  assert.deepEqual(kinds(["", "home", "pat", ".ssh"].join("/")), ["home"]);
  assert.deepEqual(kinds(["C:", "Users", "pat", "x"].join("\\")), ["home"]);
  for (const ok of [
    "/home/runner/work/x",
    "/Users/you/code",
    "/home/node/app",
    "/home/agent/workspace",
    "GET /v2/Users/usr-1",
    "request(`/Users/usr-1`)",
    "the backing/home/handle/target indexes",
    "~/code/onecli",
  ])
    assert.deepEqual(kinds(ok), [], ok);
});

test("a computer named after its owner is found, Jane's passes", () => {
  assert.deepEqual(kinds("host " + "Pats" + "-MacBook-Pro.local"), ["machine"]);
  assert.deepEqual(kinds("Pat" + "'s MacBook Air"), ["machine"]);
  for (const ok of ["Janes-MacBook-Pro.local", "an Apple MacBook Pro"])
    assert.deepEqual(kinds(ok), [], ok);
});

test("a phone number is found, a fictional one passes", () => {
  assert.deepEqual(kinds("call " + "+972" + "541234567"), ["phone"]);
  assert.deepEqual(kinds("+1 " + "212 " + "736 1234"), ["phone"]);
  for (const ok of [
    "+14155552671",
    "+1 415 555 0100",
    "+447700900123",
    "+1234567890",
    "+15555555555",
    "version +20",
  ])
    assert.deepEqual(kinds(ok), [], ok);
});

test("a card number is found, a published test card passes", () => {
  assert.deepEqual(kinds("card " + "4532" + "0151" + "1283" + "0366"), [
    "card",
  ]);
  assert.deepEqual(kinds(["4532", "0151", "1283", "0366"].join(" ")), ["card"]);
  // Only the last four digits are ever printed.
  const [card] = findSensitive("4532" + "0151" + "1283" + "0366");
  assert.equal(card.value, "…0366");
  for (const ok of [
    "4242424242424242",
    "4242 4242 4242 4242",
    "5555555555554444",
    "20260806040008",
    "1234 5678 9012 3456",
  ])
    assert.deepEqual(kinds(ok), [], ok);
});

test("an organization's SaaS subdomain is found, a vendor or made-up one passes", () => {
  assert.deepEqual(kinds(["bigco", "my.salesforce.com"].join(".")), ["tenant"]);
  assert.deepEqual(
    kinds(["bigco--uat.sandbox", "my.salesforce.com"].join(".")),
    ["tenant"],
  );
  assert.deepEqual(
    kinds(["wdc99999.us-east-1", "snowflakecomputing.com"].join(".")),
    ["tenant"],
  );
  for (const ok of [
    "acme.my.salesforce.com",
    "your-domain.my.salesforce.com",
    "api.slack.com",
    "hooks.slack.com",
    "wss-primary.slack.com",
    "edge.files.slack.com",
    "foreign.my.salesforce.com",
    "x.atlassian.net",
    "contoso-my.sharepoint.com",
    "releases.jfrog.io",
    "xy12345.us-east-1.snowflakecomputing.com",
  ])
    assert.deepEqual(kinds(ok), [], ok);
});

test("findings name the line and the shape", () => {
  const [f] = findSensitive(`one\ntwo ${at("pat", "bigco.io")}\n`);
  assert.equal(f.line, 2);
  assert.equal(f.detail, "an email address");
});

test("the command checks stdin: 1 on a finding, 0 when clean", () => {
  const run = (input) =>
    spawnSync(process.execPath, [CLI, "-"], { input, encoding: "utf8" });
  const bad = run(`PR body: reported by ${at("pat", "bigco.io")}\n`);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /<stdin>:1: an email address/);
  const good = run("PR body: reported by a user at example.com\n");
  assert.equal(good.status, 0, good.stdout + good.stderr);
});
