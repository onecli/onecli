import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { getApps } from "../apps/registry";
import {
  AMBIENT_HAZARD_PREFIXES,
  AMBIENT_HAZARD_VARS,
  PRIVATE_ONLY_PREFIXES,
  HERMETIC_BASELINE_KEY,
  HERMETIC_CA_PEM_SENTINEL,
  HERMETIC_MARKER_VAR,
  PRESERVED_AMBIENT_VARS,
  applyHermeticEnv,
  isAmbientHazard,
  normalizeTestEnv,
  pinProofDatabaseUrl,
  workerBaselineHolder,
  type HermeticBaselineHolder,
} from "./hermetic-env";

describe("normalizeTestEnv", () => {
  it("folds EDITION into NEXT_PUBLIC_EDITION and deletes it — EDITION wins, like production", () => {
    const env: NodeJS.ProcessEnv = {
      EDITION: "lane-a",
      NEXT_PUBLIC_EDITION: "lane-b",
    };
    normalizeTestEnv(env);
    expect(env.EDITION).toBeUndefined();
    expect(env.NEXT_PUBLIC_EDITION).toBe("lane-a");
  });

  it("folds an empty-string EDITION too — production's ?? would keep it, parsing as the default", () => {
    const env: NodeJS.ProcessEnv = {
      EDITION: "",
      NEXT_PUBLIC_EDITION: "lane-a",
    };
    normalizeTestEnv(env);
    expect(env.EDITION).toBeUndefined();
    expect(env.NEXT_PUBLIC_EDITION).toBe("");
  });

  it("leaves NEXT_PUBLIC_EDITION alone when EDITION is unset — it is CI's lane carrier", () => {
    const env: NodeJS.ProcessEnv = { NEXT_PUBLIC_EDITION: "lane-a" };
    normalizeTestEnv(env);
    expect(env.NEXT_PUBLIC_EDITION).toBe("lane-a");
  });

  it("deletes the load-bearing ambient hazards", () => {
    // A hand-picked subset asserted explicitly, so trimming the exported
    // list cannot silently shrink this test with it.
    const loadBearing = [
      "OAUTH_STATE_SECRET",
      "KMS_KEY_ARN",
      "DATABASE_URL",
      "REDIS_HOST",
      "STRIPE_TEAM_BASE_PRICE_ID",
      "SENTRY_CLIENT_ID",
      "MICROSOFT_CLIENT_ID",
      "RESEND_API_KEY",
      "DEV_TRUST_ANY_AUTH_ORIGIN",
      "BETTER_AUTH_SECRET",
    ];
    const env: NodeJS.ProcessEnv = {};
    for (const name of loadBearing) env[name] = "leaked";
    for (const name of AMBIENT_HAZARD_VARS) env[name] = "leaked";

    normalizeTestEnv(env);

    for (const name of loadBearing) expect(env[name]).toBeUndefined();
    for (const name of AMBIENT_HAZARD_VARS)
      expect(env[name], name).toBeUndefined();
  });

  it("deletes every ambient variable under a hazard prefix, known or not", () => {
    // The names are built from the list, so this covers each prefix: the
    // three settings the envelope backend reads, and one nobody reads yet.
    expect(AMBIENT_HAZARD_PREFIXES.length).toBeGreaterThan(0);
    const suffixes = ["ARN", "IDS", "CURRENT", "INVENTED_FOR_THIS_TEST"];
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", UNRELATED_KEY_IDS: "x" };
    const planted = AMBIENT_HAZARD_PREFIXES.flatMap((prefix) =>
      suffixes.map((suffix) => `${prefix}${suffix}`),
    );
    for (const name of planted) env[name] = "leaked";

    normalizeTestEnv(env);

    for (const name of planted) {
      expect(env[name], name).toBeUndefined();
      expect(isAmbientHazard(name), name).toBe(true);
    }
    // A prefix is matched at the start of the name only.
    expect(env.UNRELATED_KEY_IDS).toBe("x");
    expect(isAmbientHazard("UNRELATED_KEY_IDS")).toBe(false);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("keeps a hazard prefix out of a later file too", () => {
    // One worker, two files: a name under a prefix that a first file set is
    // gone before the second file loads.
    const holder: HermeticBaselineHolder = {};
    const name = `${AMBIENT_HAZARD_PREFIXES[0]}INVENTED_FOR_THIS_TEST`;
    const env: NodeJS.ProcessEnv = { [name]: "ambient", PATH: "/usr/bin" };
    applyHermeticEnv(env, holder);
    expect(env[name]).toBeUndefined();
    env[name] = "set by the first file";
    applyHermeticEnv(env, holder);
    expect(env[name]).toBeUndefined();
  });

  it("pins NODE_ENV to test and the CA pem file to the nonexistent sentinel", () => {
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "production",
      GATEWAY_CA_PEM_FILE: "/home/dev/.onecli/gateway/ca.pem",
    };
    normalizeTestEnv(env);
    expect(env.NODE_ENV).toBe("test");
    expect(env.GATEWAY_CA_PEM_FILE).toBe(HERMETIC_CA_PEM_SENTINEL);
  });

  it("preserves the deliberate pass-throughs", () => {
    const env: NodeJS.ProcessEnv = {
      CI: "true",
      POLICY_PROOF_DATABASE_URL: "postgresql://ci:ci@localhost:5440/onecli",
      LOG_LEVEL: "debug",
      HOME: "/home/dev",
      PATH: "/usr/bin",
    };
    normalizeTestEnv(env);
    expect(env.CI).toBe("true");
    expect(env.POLICY_PROOF_DATABASE_URL).toBe(
      "postgresql://ci:ci@localhost:5440/onecli",
    );
    expect(env.LOG_LEVEL).toBe("debug");
    expect(env.HOME).toBe("/home/dev");
    expect(env.PATH).toBe("/usr/bin");
  });

  it("covers every app-registry credential env var — a new integration must join the list", () => {
    // Walk the registry so a future app's envDefaults cannot silently reopen
    // the ambient-credential leak.
    const registryNames = getApps().flatMap((app) =>
      Object.values(app.configurable?.envDefaults ?? {}),
    );
    expect(registryNames.length).toBeGreaterThan(0);
    for (const name of registryNames) {
      expect(AMBIENT_HAZARD_VARS, name).toContain(name);
    }
  });

  it("classifies every production env read — a new process.env.X must be placed", () => {
    // The drift guard for the hand-maintained list: scan every literal
    // `process.env.X` read in packages/api and packages/db production
    // source and require each name to be either a deleted hazard or a
    // deliberately preserved pass-through. Adding an env read without
    // classifying it fails here — the exact drift that let ambient
    // EDITION defeat 45 suites goes loud instead of silent.
    const packageSrc = join(import.meta.dirname, "..");
    const dbSrc = join(import.meta.dirname, "../../../db/src");
    const sources = [packageSrc, dbSrc].flatMap((root) =>
      readdirSync(root, { withFileTypes: true, recursive: true })
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".test.ts") &&
            !entry.parentPath.includes("/testing"),
        )
        .map((entry) => join(entry.parentPath, entry.name)),
    );
    expect(sources.length).toBeGreaterThan(100);

    const discovered = new Set<string>();
    for (const file of sources) {
      for (const match of readFileSync(file, "utf8").matchAll(
        /process\.env\.([A-Z][A-Z0-9_]*)/g,
      )) {
        const name = match[1];
        if (name) discovered.add(name);
      }
    }
    // A floor that shows the scan ran, not a count: the open-source build, with no
    // private folders, meets about 50 names.
    expect(discovered.size).toBeGreaterThan(40);

    // A read is classified when it is a hazard (listed, or under a listed
    // prefix) or deliberately preserved.
    const unclassified = [...discovered].filter(
      (name) =>
        !isAmbientHazard(name) && !PRESERVED_AMBIENT_VARS.includes(name),
    );
    expect(unclassified, "unclassified env reads").toEqual([]);
    // The scan really met a read each prefix covers, so the prefix is doing
    // work here and is not a rule nothing exercises. The prefixes whose
    // readers are all private code are checked only where that code is.
    const hasPrivate = existsSync(join(packageSrc, "private"));
    for (const prefix of AMBIENT_HAZARD_PREFIXES) {
      if (!hasPrivate && PRIVATE_ONLY_PREFIXES.includes(prefix)) continue;
      expect(
        [...discovered].filter((name) => name.startsWith(prefix)).length,
        prefix,
      ).toBeGreaterThan(0);
    }
    // The two classes must stay disjoint, or a name could be both deleted
    // and relied upon.
    for (const name of PRESERVED_AMBIENT_VARS) {
      expect(isAmbientHazard(name), name).toBe(false);
    }
  });
});

describe("applyHermeticEnv: one worker, many files", () => {
  it("the first file normalizes and records the worker baseline", () => {
    const holder: HermeticBaselineHolder = {};
    const env: NodeJS.ProcessEnv = {
      EDITION: "lane-a",
      DATABASE_URL: "postgresql://ambient",
      PATH: "/usr/bin",
      VITEST_WORKER_ID: "1",
    };
    applyHermeticEnv(env, holder);
    expect(env.NEXT_PUBLIC_EDITION).toBe("lane-a");
    expect(env.DATABASE_URL).toBeUndefined();
    expect(holder[HERMETIC_BASELINE_KEY]).toMatchObject({
      NEXT_PUBLIC_EDITION: "lane-a",
      PATH: "/usr/bin",
      NODE_ENV: "test",
    });
    // The runner's own bookkeeping is vitest's, never part of our baseline.
    expect(holder[HERMETIC_BASELINE_KEY]).not.toHaveProperty(
      "VITEST_WORKER_ID",
    );
  });

  it("a later file starts from the baseline, not from the previous file's pins", () => {
    // The incident: the default lane (setting unset), one file pins lane-a
    // and never undoes it, and the NEXT file loaded as lane-a.
    const holder: HermeticBaselineHolder = {};
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    applyHermeticEnv(env, holder);

    env.NEXT_PUBLIC_EDITION = "lane-a";
    env.EDITION = "lane-a";
    env.DATABASE_URL = "postgresql://previous-file";
    env.GATEWAY_BASE_URL = "http://previous-file";
    env.PATH = "/changed";
    delete env.NODE_ENV;

    applyHermeticEnv(env, holder);
    expect(env.NEXT_PUBLIC_EDITION).toBeUndefined();
    expect(env.EDITION).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.GATEWAY_BASE_URL).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.NODE_ENV).toBe("test");
    expect(env).toEqual({ ...holder[HERMETIC_BASELINE_KEY] });
  });

  it("a lane's carrier survives every reset, even after another lane's pin", () => {
    const holder: HermeticBaselineHolder = {};
    const env: NodeJS.ProcessEnv = { NEXT_PUBLIC_EDITION: "lane-a" };
    applyHermeticEnv(env, holder);
    env.NEXT_PUBLIC_EDITION = "lane-b";
    env.EDITION = "lane-b";
    applyHermeticEnv(env, holder);
    expect(env.NEXT_PUBLIC_EDITION).toBe("lane-a");
    expect(env.EDITION).toBeUndefined();
  });

  it("leaves the runner's per-worker vars to vitest", () => {
    const holder: HermeticBaselineHolder = {};
    const env: NodeJS.ProcessEnv = { VITEST: "true", TEST: "true" };
    applyHermeticEnv(env, holder);
    env.VITEST_POOL_ID = "2";
    applyHermeticEnv(env, holder);
    expect(env).toMatchObject({
      VITEST: "true",
      TEST: "true",
      VITEST_POOL_ID: "2",
    });
  });
});

describe("pinProofDatabaseUrl: the pg project's step after the reset", () => {
  it("keeps the proof database in DATABASE_URL across the reset between files", () => {
    // The incident: a suite's unawaited poll queried the shared Prisma
    // client after the suite's $disconnect, the reset had just deleted
    // DATABASE_URL, and every later pg file failed "Environment variable
    // not found: DATABASE_URL". The reset alone deletes it; reset + pin,
    // as the pg setup runs them, leaves the proof database in place.
    const holder: HermeticBaselineHolder = {};
    const proof = "postgresql://ci:ci@localhost:5440/onecli";
    const env: NodeJS.ProcessEnv = { POLICY_PROOF_DATABASE_URL: proof };
    applyHermeticEnv(env, holder);
    pinProofDatabaseUrl(env);
    expect(env.DATABASE_URL).toBe(proof);

    // A suite repoints or deletes it; the next file's setup puts it back.
    delete env.DATABASE_URL;
    applyHermeticEnv(env, holder);
    expect(env.DATABASE_URL).toBeUndefined();
    pinProofDatabaseUrl(env);
    expect(env.DATABASE_URL).toBe(proof);
  });

  it("keeps the proof URL's pool size, so a local run sees CI's limit", () => {
    // CI's pool is 3 (its log: "connection limit: 3"), passed in the URL. The
    // pin copies the URL whole, query string and all, so a run with
    // `?connection_limit=3` holds the shared client to CI's pool and a test
    // that needs more fails here first, not only on CI.
    const holder: HermeticBaselineHolder = {};
    const proof =
      "postgresql://ci:ci@localhost:5440/onecli?connection_limit=3&pool_timeout=10";
    const env: NodeJS.ProcessEnv = { POLICY_PROOF_DATABASE_URL: proof };
    applyHermeticEnv(env, holder);
    pinProofDatabaseUrl(env);
    expect(env.DATABASE_URL).toBe(proof);
    expect(
      new URL(env.DATABASE_URL ?? "").searchParams.get("connection_limit"),
    ).toBe("3");
  });

  it("never revives an ambient DATABASE_URL when no proof database is opted in", () => {
    // Locally without POLICY_PROOF_DATABASE_URL the pg suites skip; a
    // developer's real DATABASE_URL must stay deleted, not come back.
    for (const proof of [undefined, ""]) {
      const holder: HermeticBaselineHolder = {};
      const env: NodeJS.ProcessEnv = {
        DATABASE_URL: "postgresql://a-real-dev-database",
        ...(proof !== undefined && { POLICY_PROOF_DATABASE_URL: proof }),
      };
      applyHermeticEnv(env, holder);
      pinProofDatabaseUrl(env);
      expect(env.DATABASE_URL).toBeUndefined();
    }
  });

  it("is wired as the pg project's only setup file, and the unit project keeps the plain reset", async () => {
    // The pin must run in the SAME setup file as the reset: a project's
    // setupFiles are appended to the root's, so a root reset plus a pg-only
    // pin would leave the gap open between the two files.
    const { default: config } = await import("../../vitest.config");
    const projects = (config.test?.projects ?? []).flatMap((project) =>
      typeof project === "object" && "test" in project ? [project] : [],
    );
    const setupOf = (name: string) =>
      projects.find((project) => project.test?.name === name)?.test?.setupFiles;
    expect(config.test?.setupFiles).toBeUndefined();
    expect(setupOf("pg")).toEqual(["./src/testing/pg-proof-env.setup.ts"]);
    expect(setupOf("unit")).toEqual(["./src/testing/hermetic-env.setup.ts"]);
    const pgSetup = readFileSync(
      join(import.meta.dirname, "pg-proof-env.setup.ts"),
      "utf8",
    );
    expect(pgSetup).toMatch(
      /applyHermeticEnv\(process\.env, workerBaselineHolder\(\)\);\s*pinProofDatabaseUrl\(process\.env\);/,
    );
  });
});

describe("setup wiring", () => {
  it("recorded this worker's baseline on globalThis", () => {
    // The reset only works if the setup keeps the baseline where the next
    // file's setup can find it: the worker's globalThis.
    const baseline = workerBaselineHolder()[HERMETIC_BASELINE_KEY];
    expect(baseline).toBeDefined();
    expect(baseline?.[HERMETIC_MARKER_VAR]).toBe("1");
    expect(baseline?.GATEWAY_CA_PEM_FILE).toBe(HERMETIC_CA_PEM_SENTINEL);
  });

  it("ran the hermetic setup before this file loaded", () => {
    // Fails on every machine if vitest.config.ts stops mounting the setup
    // file — the marker only exists when normalizeTestEnv ran in this worker.
    expect(process.env.ONECLI_TEST_HERMETIC).toBe("1");
    expect(process.env[HERMETIC_MARKER_VAR]).toBe("1");
    // The marker alone is spoofable (a shell could export it); the sentinel
    // path is not — no real environment carries this exact value, so it
    // proves normalizeTestEnv itself ran, not just that the var exists.
    expect(process.env.GATEWAY_CA_PEM_FILE).toBe(HERMETIC_CA_PEM_SENTINEL);
    // And the fold actually applied to this process: a set EDITION can only
    // be a test's own doing, never the ambient shell's.
    expect(process.env.EDITION).toBeUndefined();
  });
});
