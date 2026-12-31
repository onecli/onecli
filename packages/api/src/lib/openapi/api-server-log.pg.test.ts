import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * The REAL api-server process (`apps/api-server/src/index.ts`, started
 * with tsx as `pnpm dev` starts it), with its own request
 * logger and its own pino writing JSON lines to stdout. The other suites
 * capture the API package's logger only. This one reads everything the
 * process prints, on both streams, and proves no line of a service create,
 * an agent session start, or a session's own call holds a token or a
 * stored value.
 *
 * The server runs as a self-host whatever lane this file runs in: it is
 * handed a small named set of settings, not this process's own, and the
 * hosted sign-in needs settings no test has. Callers use a managing key
 * and an agent session's token, so no browser session is needed.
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

const send = async (
  method: "GET" | "POST" | "DELETE",
  path: string,
  bearer: string,
  body?: unknown,
) => {
  const res = await fetch(`${base}${path}`, {
    method,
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
      await db.secret.deleteMany({ where: { workspaceId: vaults } });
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

    it("a service create, two session starts and a session's own calls log no token and no value", async () => {
      // A session needs a service to be given, and the value of one is as
      // secret as a token. Built here so no key-shaped literal sits in the
      // file.
      const value = ["log-proof-value", randomBytes(24).toString("hex")].join(
        "-",
      );
      const servicesPath = `/v2/vaults/${VAULT}/services`;
      const service = await send("POST", servicesPath, key, {
        kind: "api_key",
        name: "log proof service",
        value,
        hostPattern: "api.example.com",
        injectionConfig: { headerName: "x-log-proof" },
      });
      expect(service.status).toBe(201);

      const start = (name: string) =>
        send("POST", "/v2/agent-sessions", key, {
          vaultId: VAULT,
          services: "all",
          name,
        });
      const first = await start("first");
      expect(first.status).toBe(201);
      const second = await start("second");
      expect(second.status).toBe(201);
      const firstToken = field(first.json, "token");
      const secondToken = field(second.json, "token");
      // Failures print too: a service the vault has not, and a token that no
      // longer works.
      const refused = await send("POST", "/v2/agent-sessions", key, {
        vaultId: VAULT,
        services: ["no-such-service"],
        name: "third",
      });
      expect(refused.status).toBe(404);
      // The session's own calls carry its token as the bearer.
      const own = await send("GET", "/v2/agent-sessions/me", firstToken);
      expect(own.status).toBe(200);
      const ended = await send("DELETE", "/v2/agent-sessions/me", firstToken);
      expect(ended.status).toBe(204);
      expect(
        (await send("GET", "/v2/agent-sessions/me", firstToken)).status,
      ).toBe(401);

      // The server's own request logger saw every one of these calls.
      const seen = (method: string, path: string, status: number) =>
        requestLines().filter(
          (l) => l.method === method && l.path === path && l.status === status,
        ).length;
      await waitFor(
        () => seen("GET", "/v2/agent-sessions/me", 401) === 1,
        "the last request was never logged",
      );
      expect(seen("POST", servicesPath, 201)).toBe(1);
      expect(seen("POST", "/v2/agent-sessions", 201)).toBe(2);
      expect(seen("POST", "/v2/agent-sessions", 404)).toBe(1);
      expect(seen("GET", "/v2/agent-sessions/me", 200)).toBe(1);
      expect(seen("DELETE", "/v2/agent-sessions/me", 204)).toBe(1);

      expect(output).not.toContain(value);
      for (const token of [key, firstToken, secondToken]) {
        expect(output).not.toContain(token);
        expect(output).not.toContain(secretOf(token));
      }
      for (const prefix of ["oc_agent_", "oc_key_"]) {
        expect(output).not.toContain(prefix);
      }
    }, 60_000);
  },
);
