import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The REAL api-server process (`apps/api-server/src/index.ts`, started the
 * way `test/released-clients/run.sh` starts it), with its own request
 * logger and its own pino writing JSON lines to stdout. The other suites
 * capture the API package's logger only. This one reads everything the
 * process prints, on both streams, and proves no line of a connect token
 * create, a rotation, or an agent connect holds a token.
 *
 * The server runs as a self-host whatever lane this file runs in: it is
 * handed a small named set of settings, not this process's own, and the
 * hosted sign-in needs settings no test has. Callers use a managing key
 * and a connect token, so no browser session is needed.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "srvlogproof-";
const ORG = `${P}org`;
const USER = `${P}user`;
const VAULT = `${P}v`;
const PEPPER = "pg-proof-credential-pepper-0123456789ab";
const API_SERVER = resolve(
  import.meta.dirname,
  "../../../../../apps/api-server",
);

type Db = typeof import("@onecli/db").db;
let db: Db;
let server: ChildProcess | undefined;
let base = "";
/** Everything the process printed, stdout and stderr, in order. */
let output = "";

const secretOf = (token: string) => token.split("_")[3] ?? "";

const post = async (path: string, bearer: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json: unknown = await res.json().catch(() => null);
  return { status: res.status, json };
};

const field = (json: unknown, name: string): string => {
  if (typeof json === "object" && json !== null && name in json) {
    const value: unknown = Reflect.get(json, name);
    if (typeof value === "string") return value;
  }
  throw new Error(`no ${name} in the answer`);
};

/** The request lines the server's own logger wrote. */
const requestLines = () =>
  output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): unknown => JSON.parse(line))
    .filter(
      (line): line is { path: string; method: string; status: number } =>
        typeof line === "object" &&
        line !== null &&
        "msg" in line &&
        line.msg === "request" &&
        "path" in line &&
        typeof line.path === "string",
    );

const waitFor = async (what: () => boolean, label: string) => {
  for (let i = 0; i < 300; i += 1) {
    if (what()) return;
    if (server?.exitCode !== null && server?.exitCode !== undefined) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${label}\n--- api-server output ---\n${output}`);
};

describe.skipIf(!PROOF_URL)(
  "the api-server's own log never holds a token (real process)",
  () => {
    const clean = async () => {
      const vaults = { startsWith: P };
      await db.auditLog.deleteMany({ where: { organizationId: ORG } });
      await db.managingKey.deleteMany({ where: { organizationId: ORG } });
      await db.agent.deleteMany({ where: { workspaceId: vaults } });
      await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
      await db.workspace.deleteMany({ where: { id: vaults } });
      await db.organizationMember.deleteMany({
        where: { organizationId: ORG },
      });
      await db.organization.deleteMany({ where: { id: ORG } });
      await db.user.deleteMany({ where: { id: USER } });
    };

    let key = "";

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET = PEPPER;
      ({ db } = await import("@onecli/db"));
      const credentials = await import("../credentials.js");
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      await clean();
      await db.user.create({
        data: { id: USER, email: `${USER}@example.com`, externalAuthId: USER },
      });
      await db.organization.create({
        data: {
          id: ORG,
          name: ORG,
          slug: ORG,
          members: {
            create: {
              userId: USER,
              userEmail: `${USER}@example.com`,
              role: "owner",
            },
          },
        },
      });
      await db.workspace.create({
        data: {
          id: VAULT,
          name: VAULT,
          slug: VAULT,
          organizationId: ORG,
          createdByUserId: USER,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      const made = credentials.makeCredential("key");
      await db.managingKey.create({
        data: {
          organizationId: ORG,
          userId: USER,
          tokenId: made.tokenId,
          secretHash: made.secretHash,
          name: "log proof",
          permissions: ["manage"],
          createdVia: "dashboard",
        },
      });
      key = made.token;

      // The child gets these and nothing else of this process's settings,
      // so it starts the same in every lane: as a self-host.
      const inherited = Object.fromEntries(
        ["PATH", "HOME", "TMPDIR", "LANG"].flatMap((name) => {
          const value = process.env[name];
          return value === undefined ? [] : [[name, value]];
        }),
      );
      const env: NodeJS.ProcessEnv = {
        ...inherited,
        DATABASE_URL: PROOF_URL,
        CREDENTIAL_PEPPER_SECRET: PEPPER,
        SECRET_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        BETTER_AUTH_SECRET: randomBytes(32).toString("base64"),
        // Nothing listens there: the gateway flush fails quietly.
        GATEWAY_INTERNAL_URL: "http://127.0.0.1:9",
        // JSON lines, and every level the server can print.
        NODE_ENV: "production",
        LOG_LEVEL: "trace",
        // The OS picks the port. The server prints the one it bound.
        PORT: "0",
      };
      const child = spawn(
        resolve(API_SERVER, "node_modules/.bin/tsx"),
        ["src/index.ts"],
        { cwd: API_SERVER, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      server = child;
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          output += chunk;
        });
      }
      const listening = /api-server listening on port (\d+)/;
      await waitFor(
        () => listening.test(output),
        "the api-server did not start",
      );
      base = `http://127.0.0.1:${listening.exec(output)?.[1] ?? ""}`;
    }, 60_000);

    afterAll(async () => {
      server?.kill();
      if (db) await clean();
      await db?.$disconnect();
    });

    it("a connect token create, a rotation and two agent connects log no token", async () => {
      const tokenPath = `/v2/vaults/${VAULT}/connect-token`;
      const first = await post(tokenPath, key);
      expect(first.status).toBe(201);
      const rotated = await post(tokenPath, key);
      expect(rotated.status).toBe(201);
      const firstToken = field(first.json, "connectToken");
      const liveToken = field(rotated.json, "connectToken");

      const byToken = await post("/v2/agents", liveToken, { name: "by-token" });
      expect(byToken.status).toBe(201);
      const byKey = await post("/v2/agents", key, {
        vaultId: VAULT,
        name: "by-key",
      });
      expect(byKey.status).toBe(201);
      // Failures print too: the replaced token, and a taken name.
      expect((await post("/v2/agents", firstToken, {})).status).toBe(401);
      expect(
        (await post("/v2/agents", liveToken, { name: "by-token" })).status,
      ).toBe(409);

      // The server's own request logger saw every one of these calls.
      const seen = (path: string, status: number) =>
        requestLines().filter((l) => l.path === path && l.status === status)
          .length;
      await waitFor(
        () => seen("/v2/agents", 409) === 1,
        "the last request was never logged",
      );
      expect(seen(tokenPath, 201)).toBe(2);
      expect(seen("/v2/agents", 201)).toBe(2);
      expect(seen("/v2/agents", 401)).toBe(1);

      const secrets = [
        key,
        firstToken,
        liveToken,
        field(byToken.json, "credential"),
        field(byKey.json, "credential"),
      ];
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
        expect(output).not.toContain(secretOf(secret));
      }
      for (const prefix of ["oc_connect_", "oc_agent_", "oc_key_"]) {
        expect(output).not.toContain(prefix);
      }
    }, 60_000);
  },
);
