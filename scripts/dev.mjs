#!/usr/bin/env node
// `pnpm dev` — the whole dev stack from one command and one file.
//
// The contract: a fresh clone runs `pnpm install && pnpm dev` and gets a
// working stack. This launcher makes that true by doing, in order: create or
// adopt `.env` (the ONLY env file), generate whatever secrets are missing
// (existing values are sacred), start what it can start (postgres,
// migrations, the prisma client, redis on cloud), and then hand the terminal
// to turbo, which owns the process tree and Ctrl-C.
//
// Precedence is dotenv-cli's rule, kept on purpose: shell env beats `.env`,
// `.env` beats the built-in dev defaults below.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants, homedir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeDevArgs } from "./lib/args.mjs";
import {
  ownStoreSettings,
  profileApplies,
  profileFindings,
  readDevProfile,
} from "./lib/dev-profile.mjs";
import { sharedStoreFrom, sharedStorePlan } from "./lib/gateway-dev.mjs";
import { describeQuotes, EnvFile, resolveEnv } from "./lib/env-file.mjs";
import { portBusy } from "./lib/ports.mjs";
import { generatedClientFresh } from "./lib/prisma-client.mjs";
import {
  ensureDatabaseUrl,
  ensureSecrets,
  SECRET_KEYS,
} from "./lib/secrets.mjs";

// fileURLToPath, not `.pathname`: the latter is percent-encoded, so a repo
// cloned under a path with a space breaks every check and every spawn.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENV_PATH = join(ROOT, ".env");

const red = (s) => `\x1b[31m${s}\x1b[0m`;
const yellow = (s) => `\x1b[33m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

const fail = (problem, fix) => {
  console.error(`\n${red("✗")} ${problem}`);
  if (fix) console.error(`  ${fix}\n`);
  process.exit(1);
};
const warn = (problem, fix) => {
  console.error(`${yellow("!")} ${problem}`);
  if (fix) console.error(`  ${dim(fix)}`);
};
const note = (line) => console.log(`${dim("✓")} ${line}`);

/** A spawnSync result's story — including the "binary not found" one. */
const output = (r) =>
  r.error ? String(r.error.message) : `${r.stdout ?? ""}${r.stderr ?? ""}`;
const lastLines = (r, n = 3) =>
  output(r)
    .split("\n")
    .filter((l) => l.trim())
    .slice(-n)
    .join("\n  ");

// ── the built-in dev defaults ───────────────────────────────────────────────
// What the committed `.env.dev` used to carry: the host-topology facts a
// host-run stack needs and nobody would think to set. Applied ONLY when a key
// is absent from both `.env` and the shell — a present-empty `KEY=` in `.env`
// counts as set (that is how you disable one).
const DEV_DEFAULTS = {
  // better-auth refuses sign-in/sign-up POSTs from any origin it was not told
  // about, and dev can't enumerate its origins anyway: the dev server proxies
  // the whole stack under itself, and that origin may be an ad-hoc tunnel
  // whose hostname exists for one run. So dev trusts every origin. DEV ONLY:
  // the api ignores this flag outright when NODE_ENV=production.
  DEV_TRUST_ANY_AUTH_ORIGIN: "1",
  // Where the api reads the gateway's CA to serve to install flows. The
  // gateway writes it on its first boot; the api re-reads it on demand.
  GATEWAY_CA_PEM_FILE: join(homedir(), ".onecli", "gateway", "ca.pem"),
};

const ENV_HEADER = [
  "# OneCLI dev environment — ONE file, maintained by `pnpm dev`.",
  "#",
  "# The launcher fills in anything missing (secrets, DATABASE_URL) and never",
  "# overwrites a value you set. Your shell environment always beats this file.",
  "# `.env.example` documents the optional settings.",
];

// ── docker ─────────────────────────────────────────────────────────────────
const dockerUp = () => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

// ── postgres ────────────────────────────────────────────────────────────────
const DB_UP_ARGS = [
  "compose",
  "--project-directory",
  ".",
  "-f",
  "docker/docker-compose.dev.yml",
  "up",
  "-d",
  "--wait",
  "postgres",
];

const startPostgres = (mergedEnv) => {
  const r = spawnSync("docker", DB_UP_ARGS, {
    cwd: ROOT,
    encoding: "utf8",
    env: mergedEnv,
  });
  if (r.status !== 0)
    fail("Could not start postgres via docker compose:", lastLines(r));
  note("started postgres (docker compose, onecli-postgres-1)");
};

const checkPostgres = async (mergedEnv) => {
  const url = mergedEnv.DATABASE_URL;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return warn("DATABASE_URL is not a URL I can parse; skipping the check.");
  }
  const port = Number(parsed.port || 5432);
  const local = /^(127\.0\.0\.1|localhost|::1)$/.test(parsed.hostname);
  if (!(await portBusy(port, parsed.hostname))) {
    // Only a LOCAL database is ours to start. A remote one that looks down may
    // be behind a tunnel or VPN this check cannot see.
    if (!local)
      return warn(
        `Postgres at ${parsed.hostname}:${port} did not answer; continuing anyway.`,
      );
    if (!dockerUp())
      fail(
        `Postgres is down on ${parsed.hostname}:${port} and Docker is off.`,
        "Start Docker, or point DATABASE_URL at a running Postgres.",
      );
    startPostgres(mergedEnv);
  }

  // Reachable is not usable: an unmigrated database fails nothing at boot —
  // every request just 500s with "table does not exist".
  const status = spawnSync(
    "pnpm",
    ["--filter", "@onecli/db", "exec", "prisma", "migrate", "status"],
    { cwd: ROOT, encoding: "utf8", env: { ...mergedEnv, DATABASE_URL: url } },
  );
  if (status.status === 0) return;
  if (/have not yet been applied/i.test(output(status))) {
    const deploy = spawnSync(
      "pnpm",
      ["--filter", "@onecli/db", "exec", "prisma", "migrate", "deploy"],
      { cwd: ROOT, encoding: "utf8", env: { ...mergedEnv, DATABASE_URL: url } },
    );
    if (deploy.status !== 0)
      fail("Applying migrations failed:", lastLines(deploy));
    return note("applied pending database migrations");
  }
  // Bad credentials, drift, a failed migration — show what Prisma actually
  // said rather than guessing the fix.
  fail(
    `The database is not ready:\n  ${lastLines(status)}`,
    "Fix the database (or DATABASE_URL in .env) and re-run pnpm dev.",
  );
};

// The generated client is a build artifact `pnpm install` does not produce —
// and one a `git pull` quietly strands: a client generated from an older
// schema still loads and then rejects the new fields at runtime, while the
// migration step above cannot compensate (`migrate deploy`, unlike `migrate
// dev`, never regenerates). So the gate is freshness, not loadability.
const ensurePrismaClient = () => {
  if (generatedClientFresh(join(ROOT, "packages/db"))) return;
  const gen = spawnSync(
    "pnpm",
    ["--filter", "@onecli/db", "prisma", "generate"],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );
  if (gen.status !== 0) fail("prisma generate failed:", lastLines(gen));
  note("generated the Prisma client");
};

// ── the gateway build's own start-up checks ────────────────────────────────
// A build that needs more settings than the public one lists them in its dev
// profile (scripts/lib/dev-profile.mjs). Checked here because the GATEWAY
// exits on these rather than degrading, after turbo has painted four panes,
// so the reason scrolls away.
const checkDevProfile = (profile, mergedEnv, store) => {
  const { missing, warnings } = profileFindings(profile, mergedEnv, {
    storeConfigured: store !== null,
  });
  if (missing.length)
    fail(
      `${profile.label} requires ${missing.join(", ")}, and the gateway exits without ${missing.length > 1 ? "them" : "it"}.`,
      `Set them in .env, or unset ${profile.when.name}.`,
    );
  for (const w of warnings) warn(w.problem, w.fix);
};

// ── the shared store: who needs it, and starting it ─────────────────────────
// The rule lives in scripts/lib/gateway-dev.mjs `sharedStorePlan`, beside the
// choice of binary, and mirrors the gateway's own boot check.
const ensureRedis = async (mergedEnv, { host, port }) => {
  // Only a LOCAL redis is ours to start; one already serving needs nothing.
  if (!/^(127\.0\.0\.1|localhost|::1)$/.test(host) || (await portBusy(port)))
    return;
  if (!dockerUp())
    fail(
      `Redis is not accepting connections on ${host}:${port}, and this configuration needs it.`,
      "Start Docker so pnpm dev can start redis, or run redis yourself.",
    );
  // Naming the service activates its compose profile — same dev compose file
  // (and project) as postgres, so it groups and lifecycles with the rest.
  const up = spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      ".",
      "-f",
      "docker/docker-compose.dev.yml",
      "up",
      "-d",
      "--wait",
      "redis",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...mergedEnv, SHARED_STORE_PORT: String(port) },
    },
  );
  if (up.status !== 0) fail("Could not start redis:", lastLines(up));
  note(`started redis (docker compose, onecli-redis-1) on :${port}`);
};

// ── the quiet ones ──────────────────────────────────────────────────────────
const checkPorts = async () => {
  const taken = [];
  for (const [port, who] of [
    [10254, "web"],
    [10255, "gateway"],
    [10256, "api"],
  ])
    if (await portBusy(port)) taken.push(`${port} (${who})`);
  if (taken.length)
    warn(
      `Already in use: ${taken.join(", ")} — a compose stack is probably up.`,
      "docker compose -f docker/docker-compose.yml down",
    );
};

const checkPlatform = () => {
  if (platform() !== "linux") return;
  warn(
    "On Linux `host.docker.internal` does not resolve from a container.",
    "Set ONECLI_AGENT_PROXY_ADDRESS to the docker bridge (usually 172.17.0.1) in .env.",
  );
};

// ── run ─────────────────────────────────────────────────────────────────────
const main = async () => {
  const userArgs = normalizeDevArgs(process.argv.slice(2));

  // 1 · one .env, created if missing, topped up if incomplete.
  const env = new EnvFile(ENV_PATH, { label: "pnpm dev" });
  if (!env.existed)
    for (const line of ENV_HEADER)
      env.entries.push({ kind: "comment", raw: line });

  // A key inside another value looks absent, and creating it again would
  // orphan everything the first one encrypted.
  const swallowing = env.swallowingQuotes([...SECRET_KEYS, "DATABASE_URL"]);
  if (swallowing.length)
    fail(
      `.env has a quote that is not closed on its own line: ${describeQuotes(swallowing)}. Nothing was changed.`,
      "Close or remove the quote there, then re-run pnpm dev.",
    );

  const resolved = resolveEnv(env);
  const { generated, replaced, shadowedInvalid } = ensureSecrets(env, resolved);
  ensureDatabaseUrl(env, resolved);
  if (env.save() && (generated.length || replaced.length))
    note(`generated ${[...generated, ...replaced].join(", ")} → .env`);
  for (const key of replaced)
    warn(
      `${key} in .env was not a usable key (the app rejects it at first use) — replaced it.`,
      "A rejected key never encrypted anything, so nothing is lost.",
    );
  for (const key of shadowedInvalid)
    warn(
      `${key} is exported in your shell with a value the app will reject.`,
      "Unset it (the .env value takes over) or export a valid one.",
    );
  const dupes = env.duplicates();
  if (dupes.length)
    warn(`Duplicate keys in .env (last one wins): ${dupes.join(", ")}`);
  const unclosed = env.unclosedQuotes();
  if (unclosed.length)
    warn(
      `.env has a quote that never closes: ${describeQuotes(unclosed)}`,
      "Close it. Until then the quote is part of the value, and docker compose may refuse the file.",
    );

  // 2 · the environment the stack will actually see.
  const mergedEnv = { ...DEV_DEFAULTS, ...resolveEnv(env) };

  // Pre-flight coherence: the public gateway build refuses a configured
  // shared store at boot, but only after turbo has painted five panes and the
  // reason has scrolled away. Catch it here.
  const hasPrivate = existsSync(
    join(ROOT, "apps", "gateway", "private", "Cargo.toml"),
  );
  const profile = readDevProfile(
    join(ROOT, "apps", "gateway", "private", "dev-profile.json"),
  );
  const profileOn = profileApplies(profile, mergedEnv);
  // A build may still read its own older store settings, so an existing
  // .env keeps working.
  const store = sharedStoreFrom({
    hasPrivate,
    env: mergedEnv,
    own: ownStoreSettings(profile),
  });
  const storePlan = sharedStorePlan({
    hasPrivate,
    needsStore: profileOn && profile.requiresSharedStore === true,
    storeConfigured: store !== null,
  });
  if (storePlan === "refuse")
    fail(
      "SHARED_STORE_URL is set, but this gateway build keeps its cache and approvals in memory, so it will refuse to boot.",
      "Remove SHARED_STORE_URL from .env to run a single gateway on the in-memory stores.",
    );

  // 3 · adapt to the machine.
  await checkPostgres(mergedEnv);
  ensurePrismaClient();
  if (profileOn) checkDevProfile(profile, mergedEnv, store);
  // The shared store is needed where the build's profile asks for one and
  // wherever one is configured, and pnpm dev starts what a config needs.
  if (storePlan === "start" && store) await ensureRedis(mergedEnv, store);
  await checkPorts();
  checkPlatform();

  console.log(`${dim("▸")} web :10254   api :10256   gateway :10255`);

  // 4 · hand the terminal to turbo.
  // Loose env mode for this run only: the dev tasks are uncached, and each
  // service reads its own settings from the environment built above, so the
  // turbo config does not have to list every name a service might read.
  const turboArgs = [
    "run",
    "dev",
    "--ui",
    "stream",
    "--env-mode=loose",
    ...userArgs,
  ];
  const child = spawn(join(ROOT, "node_modules/.bin/turbo"), turboArgs, {
    cwd: ROOT,
    env: mergedEnv,
    stdio: "inherit",
  });
  child.on("error", (err) =>
    fail(
      `Could not start turbo (${err.code ?? err.message}).`,
      "Run `pnpm install` first — it provides the turbo this launcher hands off to.",
    ),
  );
  // Ctrl-C reaches the whole foreground process group, turbo included — the
  // launcher only has to stay alive until turbo finishes shutting down. A
  // direct SIGTERM/SIGHUP to the launcher is forwarded (no group there).
  process.on("SIGINT", () => {});
  for (const sig of ["SIGTERM", "SIGHUP"])
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {}
    });
  child.on("exit", (code, signal) =>
    process.exit(
      code ?? (signal ? 128 + (osConstants.signals[signal] ?? 15) : 0),
    ),
  );
};

await main();
