// The personal-data check: no real person's or organization's details in the
// repo, the team's own included.
//
// It finds the shapes a pattern can name: an email address, a home folder in
// a path (`/Users/<name>/`), a computer's own name (`<Name>s-MacBook-Pro`), a
// phone number, a payment card number, and an organization's own subdomain on
// a SaaS host (`<org>.my.salesforce.com`). Made-up values pass by rule
// (`example.com`, `.test`, `acme`, a 555 number, a documented test card).
// Anything else needs an entry in ALLOWED, with the reason it is not
// personal. What no pattern can find (a company's name, an id or a payload
// copied from production, health data) is the reviewer's job: read every
// fixture, comment, image and PR text for it.
//
//   node scripts/lib/sensitive-data.mjs <file>...   check files, exit 1 on a finding
//   node scripts/lib/sensitive-data.mjs -           check stdin (a PR title,
//                                                   body or commit message)
//
// scripts/sensitive-data.test.mjs runs it over every tracked file.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Values that match a shape but are not personal data, each with the reason.
 * Matched without case. scripts/sensitive-data.test.mjs fails on an entry
 * nothing uses any more, so the list only holds what the tree needs.
 */
export const ALLOWED = new Map([
  // Made-up people at real mail providers: the tests of the rules that treat
  // a personal mailbox differently from a company domain.
  ["a@gmail.com", "made up: a personal-mailbox case"],
  ["a@outlook.com", "made up: a personal-mailbox case"],
  ["a@icloud.com", "made up: a personal-mailbox case"],
  ["alice@gmail.com", "made up: a connection label in a gateway test"],
  ["d@hey.com", "made up: a personal-mailbox case"],
  ["e@fastmail.com", "made up: a personal-mailbox case"],
  ["f@pm.me", "made up: a personal-mailbox case"],
  ["dana@gmx.de", "made up: the org-name helper's test"],
  ["dana@hey.app", "made up: the org-name helper's test"],
  ["dana@hotmail.co.uk", "made up: the org-name helper's test"],
  ["dana@hotmail.com", "made up: the org-name helper's test"],
  ["dana@icloud.com", "made up: the org-name helper's test"],
  ["dana@mail.ru", "made up: the org-name helper's test"],
  ["dana@outlook.com", "made up: the org-name helper's test"],
  ["dana@yahoo.co.jp", "made up: the org-name helper's test"],
  ["dana@yahoo.com", "made up: the org-name helper's test"],
  ["dana.cohen@gmail.com", "made up: the org-name helper's test"],
  ["john.smith@gmail.com", "made up: the org bootstrap test"],
  ["person@gmail.com", "made up: a sign-up test"],
  ["person@googlemail.com", "made up: a Google-hosted address test"],
  ["person@outlook.com", "made up: a sign-up test"],
  ["person@proton.me", "made up: a sign-up test"],
  ["someone@gmail.com", "made up: a sign-in lookup test"],
  // Made-up senders at real throwaway-mail domains: tests that need domains
  // on a real list of such providers.
  ["bot@mailinator.com", "made up: a throwaway-mail case"],
  ["bot2@mailinator.com", "made up: a throwaway-mail case"],
  ["bot@deep.sub.mailinator.com", "made up: a throwaway-mail case"],
  ["bot@farm.amazonaws.com", "made up: a throwaway-mail case"],
  ["bot@x.loves-beer.com", "made up: a throwaway-mail case"],
  ["bot@zq8k2.lsa1230.dpdns.org", "made up: a throwaway-mail case"],
  ["old-user@mailinator.com", "made up: a throwaway-mail case"],
  ["old@mailinator.com", "made up: a throwaway-mail case"],
  ["person@mailinator.com", "made up: a throwaway-mail case"],
  ["secret-local-part@mailinator.com", "made up: a throwaway-mail case"],
  // Generated fake people in test payloads.
  ["corrine@halvorson.biz", "made up: a generated fixture"],
  ["milan@littel.info", "made up: a generated fixture"],
  ["sylvan_kulas@shieldslabadie.ca", "made up: a generated fixture"],
  // Placeholders in vendor shapes.
  ["sa@proj.iam.gserviceaccount.com", "a placeholder GCP service account"],
  ["sa@project.iam.gserviceaccount.com", "a placeholder GCP service account"],
  ["xxx@sentry.io", "a placeholder Sentry DSN in a vendored reference"],
  [
    "orgfarm-0a1b2c3d4e-dev-ed.develop.my.salesforce.com",
    "a made-up Salesforce developer org",
  ],
  // Public author metadata of vendored third-party files.
  [
    "steve.francia@gmail.com",
    "the public author of vendored third-party files",
  ],
  // Google Calendar ids: a calendar's address, not a person's.
  ["team@group.calendar.google.com", "a made-up shared calendar's id"],
  [
    "holiday@group.v.calendar.google.com",
    "the end of the id of Google's own public holiday calendars",
  ],
  // Service addresses, not people.
  ["git@github.com", "GitHub's SSH remote user"],
  ["git@gist.github.com", "GitHub Gist's SSH remote user"],
  ["git@gitlab.com", "GitLab's SSH remote user"],
]);

/** Domains made up by convention (RFC 2606 and 6761, and the usual fakes). */
const PLACEHOLDER_LABEL =
  /^(test|invalid|localhost|local|internal)$|example|acme|contoso|fabrikam|initech|globex|northwind/;
const PLACEHOLDER_DOMAIN = new Set([
  "company.com",
  "domain.com",
  "email.com",
  "evil.com",
  "orga.com",
  "orgb.com",
  "other.com",
  "test.com",
  "unknown.com",
]);
/** The product's own domain: its role addresses and the team's work mail. */
const OWN_DOMAIN = /(^|\.)onecli\.(sh|dev|com|io)$/;
/** Not mailboxes: OpenSSH names its algorithms `<name>@openssh.com`, and
 * GitHub's no-reply addresses name a public handle only. */
const NOT_A_MAILBOX = /^(openssh\.com|users\.noreply\.github\.com)$/;

const isPlaceholderDomain = (domain) => {
  const d = domain.toLowerCase();
  if (PLACEHOLDER_DOMAIN.has(d) || OWN_DOMAIN.test(d) || NOT_A_MAILBOX.test(d))
    return true;
  // One-letter names (`a.com`, `x.io`) are placeholders in every test.
  if (/^[a-z]\.[a-z]{2,3}$/.test(d)) return true;
  const labels = d.split(".");
  // A version, not a host: `pkg@1.7.0.patch`.
  if (labels.some((label) => /^\d+$/.test(label))) return true;
  return labels.some((label) => PLACEHOLDER_LABEL.test(label));
};

const EMAIL =
  /(?<![\w.%+-])[A-Za-z0-9][\w.%+-]*@((?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,})(?![\w-])/g;

/** A home folder in a path, followed by more path. The lookbehind skips
 * `a/home/b` word lists, the trailing separator skips REST paths like
 * `/Users/<id>`. */
const HOME =
  /(?<![\w.~-])(?:\/Users|\/home|[A-Za-z]:\\{1,2}Users)[/\\]{1,2}([A-Za-z][\w.-]*)[/\\]/g;
const GENERIC_HOME = new Set([
  "admin",
  "agent",
  "app",
  "bob",
  "alice",
  "coder",
  "dev",
  "ec2-user",
  "example",
  "jane",
  "me",
  "node",
  "root",
  "runner",
  "shared",
  "someone",
  "u",
  "ubuntu",
  "user",
  "username",
  "vscode",
  "you",
]);

/** A computer named after its owner, as macOS and Windows name them. */
const MACHINE =
  /\b([A-Z][a-z]+)(?:'s |’s |s-)(?:MacBook|MBP|iMac|Mac-?mini|Mac-?Studio|Mac-?Pro|ThinkPad|PC|Laptop|Desktop)\b/g;
const GENERIC_OWNER = new Set(["Jane", "Your", "Example", "Someone"]);

/** E.164: a plus, 8 to 15 digits, optional single separators. */
const PHONE = /(?<![\w+])\+\d(?:[ .-]?\d){7,14}(?![\w])/g;
/** Fictional ranges: North America's 555 exchange (555-01xx in any form),
 * Ofcom's drama numbers (London and mobile), and runs like +15555555555 or
 * +1234567890. */
const isFictionalPhone = (digits) =>
  /^1\d{3}555\d{4}$/.test(digits) ||
  /55501\d\d$/.test(digits) ||
  /^44(7700900|2079460)\d{3}$/.test(digits) ||
  /^\d{1,3}?(\d)\1{6,}$/.test(digits) ||
  "01234567890123456789".includes(digits);

/** 13 to 19 digits, in groups of four or run together. */
const CARD = /(?<![\w.-])\d{4}(?:[ -]?\d{3,4}){2,3}(?:[ -]?\d{1,4})?(?![\w])/g;
/** Card test numbers the payment processors publish. */
const TEST_CARDS = new Set([
  "4242424242424242",
  "4000056655665556",
  "4000000000000002",
  "4000000000009995",
  "4000000000000077",
  "4000002500003155",
  "4111111111111111",
  "5555555555554444",
  "2223003122003222",
  "5200828282828210",
  "5105105105105100",
  "378282246310005",
  "371449635398431",
  "6011111111111117",
  "6011000990139424",
  "3056930009020004",
  "36227206271667",
  "3566002020360505",
  "6200000000000005",
]);
const luhn = (digits) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
};
const looksLikeCard = (digits) => {
  const n = digits.length;
  const brand =
    (/^4/.test(digits) && [13, 16, 19].includes(n)) ||
    (/^(5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d\d|27[01]\d|2720)/.test(digits) &&
      n === 16) ||
    (/^3[47]/.test(digits) && n === 15) ||
    (/^(6011|65|64[4-9])/.test(digits) && n >= 16 && n <= 19);
  return brand && luhn(digits);
};

/** SaaS hosts where the first label is the organization's own name. */
const TENANT =
  /(?<![\w.-])((?:[a-z0-9-]+\.)*?[a-z0-9-]+)\.(my\.salesforce\.com|lightning\.force\.com|my\.site\.com|atlassian\.net|slack\.com|zendesk\.com|okta\.com|oktapreview\.com|auth0\.com|myshopify\.com|sharepoint\.com|service-now\.com|freshdesk\.com|snowflakecomputing\.com|jfrog\.io|bamboohr\.com|my\.workday\.com)(?![\w-])/gi;
/** Labels the vendors use for their own hosts. */
const VENDOR_LABEL =
  /^(api|app|apps|auth|developer|developers|docs|edge|files|help|hooks|login|oauth2?|releases|sfc-repo|status|support|www|wsc|wss-[a-z]+|sandbox|develop|scratch|patch|us-east-\d|us-west-\d|eu-west-\d|eu-central-\d)$/;
/** Made-up organization names the tests and docs use. `xy12345` is
 * Snowflake's documented account locator. */
const FAKE_LABEL =
  /acme|contoso|example|test|demo|evil|other|wrong|foreign|^xy12345$|^your|^my|^[a-z]$|^[a-z]-\d$/;
const isVendorOrFakeHost = (labels) =>
  labels.some((l) => FAKE_LABEL.test(l)) ||
  labels.every((l) => VENDOR_LABEL.test(l));

const KINDS = {
  email: "an email address",
  home: "a home folder",
  machine: "a computer's own name",
  phone: "a phone number",
  card: "a payment card number",
  tenant: "an organization's SaaS subdomain",
};

const allowed = (value) => ALLOWED.has(value.toLowerCase());

/**
 * The personal data in one text. Each finding is `{ kind, detail, line,
 * value }`: `detail` names the shape, `value` the match, for callers that may
 * print it.
 */
export const findSensitive = (text) => {
  const findings = [];
  const lines = text.split("\n");
  const push = (kind, i, value) =>
    findings.push({ kind, detail: KINDS[kind], line: i + 1, value });
  lines.forEach((line, i) => {
    for (const m of line.matchAll(EMAIL))
      if (!isPlaceholderDomain(m[1]) && !allowed(m[0])) push("email", i, m[0]);
    for (const m of line.matchAll(HOME))
      if (!GENERIC_HOME.has(m[1].toLowerCase()) && !allowed(m[0]))
        push("home", i, m[0]);
    for (const m of line.matchAll(MACHINE))
      if (!GENERIC_OWNER.has(m[1]) && !allowed(m[0])) push("machine", i, m[0]);
    for (const m of line.matchAll(PHONE)) {
      const digits = m[0].replace(/\D/g, "");
      if (!isFictionalPhone(digits) && !allowed(m[0])) push("phone", i, m[0]);
    }
    for (const m of line.matchAll(CARD)) {
      const digits = m[0].replace(/\D/g, "");
      if (looksLikeCard(digits) && !TEST_CARDS.has(digits) && !allowed(m[0]))
        // Never echo a card number whole, even to a CI log.
        push("card", i, `…${digits.slice(-4)}`);
    }
    for (const m of line.matchAll(TENANT))
      if (!isVendorOrFakeHost(m[1].toLowerCase().split(".")) && !allowed(m[0]))
        push("tenant", i, m[0]);
  });
  return findings;
};

/** Lockfiles and vendored data lists hold no prose a person wrote. */
const SKIP =
  /(^|\/)(pnpm-lock\.yaml|Cargo\.lock|package-lock\.json)$|^packages\/infra\/lambdas\/pre-signup\/disposable-domains\.json$/;
const SELF = new Set([
  "scripts/lib/sensitive-data.mjs",
  "scripts/sensitive-data.test.mjs",
]);

/** The tracked files of a checkout. */
export const trackedFiles = (root) =>
  execFileSync("git", ["-C", root, "ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);

/** Every finding in the listed files, with the file named. Binary files and
 * symlinks are skipped. */
export const scanFiles = (root, files) => {
  const out = [];
  for (const file of files) {
    if (SKIP.test(file)) continue;
    let text;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    for (const f of findSensitive(text)) out.push({ file, ...f });
  }
  return out;
};

/** Every ALLOWED entry no text in the listed files still holds. The check
 * and its test name entries themselves, so they do not count. */
export const unusedAllowed = (root, files) => {
  const left = new Set(ALLOWED.keys());
  for (const file of files) {
    if (SKIP.test(file) || SELF.has(file) || !left.size) continue;
    let text;
    try {
      text = readFileSync(join(root, file), "utf8").toLowerCase();
    } catch {
      continue;
    }
    for (const v of left) if (text.includes(v)) left.delete(v);
  }
  return [...left];
};

export const formatFinding = (f) =>
  `${f.file ?? "<stdin>"}:${f.line}: ${f.detail}: ${f.value}`;

const main = (args) => {
  const findings =
    args.length === 0 || args[0] === "-"
      ? findSensitive(readFileSync(0, "utf8"))
      : scanFiles(process.cwd(), args);
  for (const f of findings) console.log(formatFinding(f));
  if (findings.length)
    console.error(
      `${findings.length} finding(s). Replace each with a made-up value of the same shape (example.com, a 555 number), or add it to ALLOWED in scripts/lib/sensitive-data.mjs with the reason it is not personal.`,
    );
  return findings.length ? 1 : 0;
};

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2));
