import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect } from "vitest";

import { DOOR_SECRET, SIGNED_IN_PERSON, startApiApp } from "../src/api.js";
import { E2E_PEPPER } from "../src/credentials.js";
import type { GatewayHandle } from "../src/gateway.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The connect script, run for real: `sh` and `curl`, the real api over
 * http, the real gateway.
 *
 * The script sets up a place that already holds a session's token, where
 * there is no CLI (a sandbox). It takes no arguments and reads the token
 * from `ONECLI_AGENT_TOKEN`.
 *
 * - The script, fetched from the api, writes `agent.env` and the gateway's
 *   certificate. It prints no token.
 * - A shell that reads `agent.env` reaches a TLS upstream through the
 *   gateway with plain `curl`: the proxy address, the token and the
 *   certificate in the file are all it needs.
 * - After the session is ended, the same command is refused by the gateway
 *   with 407.
 * - It refuses a token that is not a session's, and any argument.
 *
 * Hermetic: the upstream is a local stub and the script writes only into a
 * scratch folder.
 */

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
    internalSecret: DOOR_SECRET,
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
        authorization: SIGNED_IN_PERSON,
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

/** One `sh` command in a scratch home, with nothing of this shell's own
 * but what `env` adds. */
const sh = (home: string, args: string[], env: Record<string, string> = {}) =>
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
          ...env,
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
    "sets up a place that holds a session's token, whose shell then reaches an upstream through the gateway until the session ends",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({ withApiKey: true });
      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
          GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
        },
      });
      const api = await servedApi(cx, gw);
      const home = mkdtempSync(join(tmpdir(), "onecli-connect-e2e-"));
      try {
        // The script as anyone gets it: the same text, no secret in it.
        const fetched = await fetch(`${api.origin}/v1/install/connect`);
        expect(fetched.status).toBe(200);
        const text = await fetched.text();
        expect(text).not.toContain(cx.ids.sessionToken);
        const script = join(home, "connect.sh");
        writeFileSync(script, text);
        const held = {
          ONECLI_AGENT_TOKEN: cx.ids.sessionToken,
          ONECLI_API_HOST: api.origin,
        };

        // Any argument is refused, and so is a token that is not a
        // session's. Neither writes a file.
        // The script's own refusal: exit 1 and its words, so a shell error
        // in the script does not pass for one.
        const withArgument = await sh(home, [script, "--name", "box"], held);
        expect(withArgument.status).toBe(1);
        expect(withArgument.stderr).toContain(
          "onecli: This script takes no arguments.",
        );
        const wrongShape = await sh(home, [script], {
          ...held,
          ONECLI_AGENT_TOKEN: cx.ids.apiKey,
        });
        expect(wrongShape.status).toBe(1);
        expect(wrongShape.stderr).toContain(
          "onecli: ONECLI_AGENT_TOKEN does not hold an agent session's token.",
        );
        expect(wrongShape.stderr).not.toContain(cx.ids.apiKey);
        expect(existsSync(join(home, "state", "agent.env"))).toBe(false);

        const ran = await sh(home, [script], held);
        expect(ran.stderr).toBe("");
        expect(ran.status).toBe(0);
        // The token is not printed.
        expect(ran.stdout).not.toContain("oc_agent_");

        const envFile = join(home, "state", "agent.env");
        const written = readFileSync(envFile, "utf8");
        expect(written).toContain("ONECLI_AGENT_TOKEN=");
        expect(written).not.toContain("ONECLI_AGENT_CREDENTIAL");
        expect(statSync(envFile).mode & 0o777).toBe(0o600);
        expect(
          readFileSync(join(home, "state", "gateway-ca.pem"), "utf8").trim(),
        ).toBe(readFileSync(gw.caPath, "utf8").trim());

        // What a tool in that shell does. The file sends nothing for
        // 127.0.0.1 through the proxy, and the stub lives there, so that
        // one list is emptied for this command. The proxy address, the
        // token and the certificate are the file's own.
        const call = [
          "-c",
          `. '${envFile}' && NO_PROXY= no_proxy= curl -sS -o /dev/null ` +
            `-w '%{http_code} %{http_connect}' '${upstream.url("/v1/models")}'`,
        ];
        const through = await sh(home, call);
        expect(through.stderr).toBe("");
        expect(through.stdout).toBe("200 200");
        expect(await upstream.waitForRequests(1)).toHaveLength(1);

        const gone = await api.asPerson(
          "DELETE",
          `/agent-sessions/${cx.ids.session}`,
        );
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
