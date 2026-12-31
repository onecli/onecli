import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

import { E2E_PEPPER } from "./src/pepper.js";

// Two projects, one per binary. `tests/` runs the public gateway on the
// in-memory stores. `private/` (absent from the open-source build) runs the
// private build with every private feature switched on. The harness reads
// GATEWAY_E2E_TARGET to pick the binary and its spawn env (src/binary.ts).
const privateDir = fileURLToPath(new URL("./private", import.meta.url));
const projects = [
  { name: "public", include: ["tests/**/*.test.ts"], target: "public" },
  ...(existsSync(privateDir)
    ? [
        {
          name: "private",
          include: ["private/**/*.test.ts"],
          target: "private",
        },
      ]
    : []),
];

export default defineConfig({
  test: {
    // Verifies and freezes the template database every test clones.
    globalSetup: ["./src/globalSetup.ts"],
    // Each test spawns a real gateway process (a pool of up to 5 Postgres
    // connections) plus its own Prisma client against its own database. Cap the
    // fleet so the connection budget stays well inside the server's limit — see
    // the connection-budget note in README.md.
    poolOptions: { forks: { maxForks: 4 } },
    // Spawning the binary, cloning a database and waiting on /healthz all cost
    // real time; the approval scenarios additionally hold a socket open.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Diagnostics matter more than brevity here: when a black-box test fails you
    // are looking at captured child-process output, not a stack trace.
    printConsoleTrace: false,
    env: {
      // The one symmetric secret every process in a scenario must share: the
      // fixtures encrypt with it (via @onecli/api's local-AES service, which
      // reads it at module load) and the spawned gateway decrypts with it. A
      // fixed test key, never a production value: 32 bytes counting up from
      // 0, built here so the file holds no key-shaped literal.
      SECRET_ENCRYPTION_KEY: Buffer.from(
        Array.from({ length: 32 }, (_, i) => i),
      ).toString("base64"),
      // The in-process API (fixtures, and the scenarios that drive the
      // control plane directly) runs the edition every spawned gateway runs:
      // onprem with local AES. CI sets the hosted value of the two settings
      // below job-wide, and @onecli/api reads the edition at module load, so
      // without this the in-process API expected the key service and could
      // not read what the fixtures encrypted.
      EDITION: "onprem",
      NEXT_PUBLIC_EDITION: "onprem",
      // The in-process API makes session tokens (`src/session.ts` starts
      // sessions through its session service) under the pepper every
      // spawned gateway checks them with.
      CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
    },
    projects: projects.map(({ name, include, target }) => ({
      extends: true,
      test: { name, include, env: { GATEWAY_E2E_TARGET: target } },
    })),
  },
});
