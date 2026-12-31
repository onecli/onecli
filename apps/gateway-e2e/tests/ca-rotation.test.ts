import { execFile } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, vi } from "vitest";

import { DOOR_SECRET, startApiApp } from "../src/api.js";
import { gatewayBinary } from "../src/binary.js";
import { E2E_PEPPER } from "../src/credentials.js";
import type { GatewayHandle } from "../src/gateway.js";
import { hasGit } from "../src/git.js";
import { throughMitm } from "../src/mitm.js";
import { scenario, type Cx } from "../src/scenario.js";
import { connectTunnel } from "../src/tunnel.js";
import type { StubUpstream } from "../src/upstream.js";

/**
 * A change of the gateway's CA, with the real binary, the real api and real
 * clients: `--rotate-ca publish`, `switch`, `drop-old`, and a restart after
 * each, as an operator runs them.
 *
 * An agent that took its certificates before the change and never asks again
 * keeps working at every step, and so does one that asks at any step.
 */

const run = promisify(execFile);

const ENV = {
  CREDENTIAL_PEPPER_SECRET: E2E_PEPPER,
  GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
};

const rotate = async (dataDir: string, step: string): Promise<string> =>
  (
    await run(gatewayBinary(), ["--rotate-ca", step, "--data-dir", dataDir])
  ).stdout.trim();

const REACHED = "reached the upstream";

/** The gateway's two counts of clients that do not accept its certificate. */
const LEFT_OR_REFUSED = /"metric":"client_(left_at|refused)_certificate"/g;

/** What becomes of an HTTPS call through `gw` by each client that trusts
 * `caPath` alone: REACHED when `upstream` received it, else what the client
 * says. */
const callAs = async (
  gw: GatewayHandle,
  token: string,
  upstream: StubUpstream,
  caPath: string,
): Promise<Record<string, string>> => {
  const { authority } = upstream;
  const proxy = `http://x:${token}@127.0.0.1:${String(gw.port)}`;
  const clients: Record<string, () => Promise<unknown>> = {
    node: () =>
      throughMitm(gw.origin, { authority, path: "/node", token, caPath }),
    curl: () =>
      run("curl", [
        ...["-sS", "--proxy", proxy, "--cacert", caPath],
        `https://${authority}/curl`,
      ]),
  };
  if (hasGit) {
    // The upstream is no repository, so git fails even when it is answered.
    clients.git = () =>
      run("git", ["ls-remote", `https://${authority}/git`], {
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSL_CAINFO: caPath,
          HTTPS_PROXY: proxy,
        },
      });
  }
  const outcomes: Record<string, string> = {};
  for (const [name, call] of Object.entries(clients)) {
    const before = upstream.requests().length;
    const said = await call().then(() => "no error", String);
    const reached = upstream
      .requests()
      .slice(before)
      .some((request) => request.url.startsWith(`/${name}`));
    outcomes[name] = reached ? REACHED : said;
  }
  return outcomes;
};

const ALL_REACHED = {
  node: REACHED,
  curl: REACHED,
  ...(hasGit ? { git: REACHED } : {}),
};

/** The api on `gw`'s data dir, and the list it hands out right now. */
const withApi = async (cx: Cx, gw: GatewayHandle) => {
  const { app, restore } = await startApiApp(cx, gw, {
    internalSecret: DOOR_SECRET,
    env: { GATEWAY_CA_PEM_FILE: gw.caPath },
  });
  const { agentSessionGatewayCaSchema } =
    await import("@onecli/api/lib/openapi/agent-sessions-me");
  return {
    restore,
    published: async () => (await app.request("/v1/gateway/ca")).text(),
    refreshed: async () => {
      const res = await app.request("/v2/agent-sessions/me/gateway-ca", {
        headers: { authorization: `Bearer ${cx.ids.sessionToken}` },
      });
      expect(res.status).toBe(200);
      return agentSessionGatewayCaSchema.parse(await res.json()).pem;
    },
  };
};

const count = (pem: string): number =>
  pem.split("-----BEGIN CERTIFICATE-----").length - 1;

describe("a change of the gateway's CA", () => {
  scenario("breaks no agent at any step", async (cx) => {
    const upstream = await cx.upstreamTls();
    await cx.seed();
    let gw = await cx.startGateway({ env: ENV });
    const { dataDir } = gw;
    const api = await withApi(cx, gw);
    const held = mkdtempSync(join(tmpdir(), "onecli-ca-held-"));
    const hold = (name: string, pem: string): string => {
      const path = join(held, `${name}.pem`);
      writeFileSync(path, pem);
      return path;
    };
    try {
      const old = hold("old", await api.published());
      const holders = [old];

      for (const [step, handedOut] of [
        ["publish", 2],
        ["switch", 2],
        ["drop-old", 1],
      ] as const) {
        expect(await rotate(dataDir, step)).toBe("done");
        // The api hands the new list out before the gateway restarts, and
        // that list must already do for the gateway still running.
        const pem = await api.published();
        expect(count(pem), step).toBe(handedOut);
        expect(await api.refreshed(), step).toBe(pem);
        const latest = hold(step, pem);
        expect(
          await callAs(gw, cx.ids.sessionToken, upstream, latest),
          `${step}, before the restart`,
        ).toEqual(ALL_REACHED);

        await gw.terminate();
        gw = await cx.startGateway({ dataDir, env: ENV });
        holders.push(latest);
        for (const caPath of holders) {
          expect(
            await callAs(gw, cx.ids.sessionToken, upstream, caPath),
            `${step}, holding ${caPath}`,
          ).toEqual(ALL_REACHED);
        }
        // None of these counts as an agent that does not trust the CA.
        expect(gw.logs()).not.toMatch(LEFT_OR_REFUSED);
      }

      // The change is real: the CA handed out at the end is another one.
      expect(readFileSync(holders[3]!, "utf8")).not.toBe(
        readFileSync(old, "utf8"),
      );
      expect(await rotate(dataDir, "drop-old")).toBe("already done");
    } finally {
      await api.restore();
      rmSync(held, { recursive: true, force: true });
    }
  });

  scenario("counts every agent that refuses the certificate", async (cx) => {
    const upstream = await cx.upstreamTls();
    await cx.seed();
    const gw = await cx.startGateway();
    const stranger = mkdtempSync(join(tmpdir(), "onecli-ca-stranger-"));
    try {
      await run(gatewayBinary(), ["--generate-ca", "--data-dir", stranger]);
      const answers = await callAs(
        gw,
        cx.ids.sessionToken,
        upstream,
        join(stranger, "gateway", "ca.pem"),
      );
      expect(Object.values(answers)).not.toContain(REACHED);
      expect(upstream.requests()).toHaveLength(0);

      // Some TLS libraries check the certificate last: the client finishes
      // the handshake, then leaves with nothing asked.
      const late = await connectTunnel(gw.origin, {
        authority: upstream.authority,
        user: "x",
        token: cx.ids.sessionToken,
      });
      if (late.kind !== "open") throw new Error("the CONNECT was refused");
      const ca = readFileSync(gw.caPath, "utf8");
      const tls = await late.tunnel.tls({ ca, servername: upstream.host });
      tls.end();

      // Whether curl and git say why or just leave is up to the TLS library
      // they were built with. Each client counts once either way.
      const clients = Object.keys(answers).length + 1;
      await vi.waitFor(
        () => expect(gw.logs().match(LEFT_OR_REFUSED)).toHaveLength(clients),
        { timeout: 5_000 },
      );
      expect(gw.logs()).not.toContain(cx.ids.sessionToken);
    } finally {
      rmSync(stranger, { recursive: true, force: true });
    }
  });

  scenario(
    "does not start on a key that is not the certificate's",
    async (cx) => {
      await cx.seed();
      const gw = await cx.startGateway();
      await gw.terminate();
      const other = mkdtempSync(join(tmpdir(), "onecli-ca-other-"));
      try {
        await run(gatewayBinary(), ["--generate-ca", "--data-dir", other]);
        copyFileSync(
          join(other, "gateway", "ca.key"),
          join(gw.dataDir, "gateway", "ca.key"),
        );
        await expect(cx.startGateway({ dataDir: gw.dataDir })).rejects.toThrow(
          "the first certificate does not belong to the CA key",
        );
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    },
  );
});
