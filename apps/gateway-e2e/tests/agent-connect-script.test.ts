import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";

import { PERSON_SESSION, startApiApp } from "../src/api.js";
import { E2E_PEPPER } from "../src/credentials.js";
import type { GatewayHandle } from "../src/gateway.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The connect script, run for real: `sh` and `curl`, the real api over
 * http, the real gateway.
 *
 * - A person makes the vault's connect token. The script, fetched from the
 *   api, trades it and writes `agent.env` and the gateway's certificate.
 * - A shell that reads `agent.env` reaches a TLS upstream through the
 *   gateway with plain `curl`: the proxy address, the credential and the
 *   certificate in the file are all it needs.
 * - After the person disconnects the agent, the same command is refused by
 *   the gateway with 407.
 *
 * Hermetic: the upstream is a local stub and the script writes only into a
 * scratch folder.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);

/**
 * The real api, served over http on a port of its own, on the scenario's
 * database, told where the gateway and its certificate are.
 */
const servedApi = async (cx: Cx, gw: GatewayHandle) => {
  // The port first: the api bakes its own address into the script.
  let handle: (request: Request) => Response | Promise<Response> = () =>
    new Response(null, { status: 503 });
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const method = req.method ?? "GET";
      const hasBody = method !== "GET" && method !== "HEAD";
      void Promise.resolve()
        .then(() =>
          handle(
            new Request(`${origin}${req.url ?? "/"}`, {
              method,
              headers,
              ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
            }),
          ),
        )
        .then(async (answer) => {
          res.writeHead(answer.status, Object.fromEntries(answer.headers));
          res.end(Buffer.from(await answer.arrayBuffer()));
        })
        .catch((error: unknown) => {
          // A throw in the api is a 500 the script sees, not a lost reply.
          res.writeHead(500).end(String(error));
        });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the api has no port");
  }
  const origin = `http://127.0.0.1:${String(address.port)}`;

  const { app, restore } = await startApiApp(cx, gw, {
    internalSecret: INTERNAL_SECRET,
    selfUrl: origin,
    env: {
      GATEWAY_CA_PEM_FILE: gw.caPath,
      ONECLI_AGENT_PROXY_ADDRESS: `127.0.0.1:${String(gw.port)}`,
    },
  });
  handle = (request) => app.fetch(request);

  const asPerson = (method: string, path: string) =>
    fetch(`${origin}/v2${path}`, {
      method,
      headers: {
        authorization: PERSON_SESSION,
        "x-organization-id": cx.ids.org,
      },
    });

  return {
    origin,
    asPerson,
    close: async () => {
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
      await restore();
    },
  };
};

/** One `sh` command in a scratch home, with nothing of this shell's own. */
const sh = (home: string, args: string[]) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((done) => {
    execFile(
      "sh",
      args,
      {
        cwd: home,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          ONECLI_HOME: join(home, "state"),
          ONECLI_PROFILE: join(home, "profile"),
        },
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === "number" ? error.code : 0;
        done({ status: error ? code || 1 : 0, stdout, stderr });
      },
    );
  });

describe("the connect script against the real api and gateway", () => {
  scenario(
    "connects a place, whose shell then reaches an upstream through the gateway until it is disconnected",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      // Seeds the person whose session makes the connect token.
      await cx.seed({ withApiKey: true });
      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
          GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        },
      });
      const api = await servedApi(cx, gw);
      const home = mkdtempSync(join(tmpdir(), "onecli-connect-e2e-"));
      try {
        const token = await api.asPerson(
          "POST",
          `/vaults/${cx.ids.workspace}/connect-token`,
        );
        expect(token.status).toBe(201);
        const minted: unknown = await token.json();
        if (
          typeof minted !== "object" ||
          minted === null ||
          !("connectToken" in minted) ||
          typeof minted.connectToken !== "string"
        ) {
          throw new Error("no connect token in the answer");
        }
        const { connectToken } = minted;

        // The script as a person gets it.
        const fetched = await fetch(`${api.origin}/v1/install/connect`);
        expect(fetched.status).toBe(200);
        const script = join(home, "connect.sh");
        writeFileSync(script, await fetched.text());

        const ran = await sh(home, [script, connectToken, "--name", "e2e-box"]);
        expect(ran.stderr).toBe("");
        expect(ran.status).toBe(0);
        // The token and the credential are not printed.
        expect(ran.stdout).not.toContain(connectToken);
        expect(ran.stdout).not.toContain("oc_agent_");

        const envFile = join(home, "state", "agent.env");
        expect(readFileSync(envFile, "utf8")).not.toContain(connectToken);
        expect(
          readFileSync(join(home, "state", "gateway-ca.pem"), "utf8").trim(),
        ).toBe(readFileSync(gw.caPath, "utf8").trim());
        const made = await cx.db.prisma.agent.findMany({
          where: { workspaceId: cx.ids.workspace, name: "e2e-box" },
          select: { id: true },
        });
        expect(made).toHaveLength(1);
        const agentId = made[0]?.id ?? "";

        // What a tool in that shell does. The file sends nothing for
        // 127.0.0.1 through the proxy, and the stub lives there, so that
        // one list is emptied for this command. The proxy address, the
        // credential and the certificate are the file's own.
        const call = [
          "-c",
          `. '${envFile}' && NO_PROXY= no_proxy= curl -sS -o /dev/null ` +
            `-w '%{http_code} %{http_connect}' '${upstream.url("/v1/models")}'`,
        ];
        const through = await sh(home, call);
        expect(through.stderr).toBe("");
        expect(through.stdout).toBe("200 200");
        expect(await upstream.waitForRequests(1)).toHaveLength(1);

        const gone = await api.asPerson("DELETE", `/agents/${agentId}`);
        expect(gone.status).toBe(204);

        // The very next call from the same shell.
        const refused = await sh(home, call);
        expect(refused.stdout).toBe("000 407");
        expect(refused.status).not.toBe(0);
        expect(upstream.requests()).toHaveLength(1);
      } finally {
        rmSync(home, { recursive: true, force: true });
        await api.close();
      }
    },
  );
});
