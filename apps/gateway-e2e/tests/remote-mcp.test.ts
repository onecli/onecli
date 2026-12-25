import { describe, expect } from "vitest";

import type { PermissionWrite } from "@onecli/api/services/permission-service";

import { useApiServices } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { throughMitm } from "../src/mitm.js";
import { scenario, type Cx } from "../src/scenario.js";
import { listOn } from "../src/session.js";

/**
 * A remote MCP server connected from its URL.
 *
 * Its token is for one server: the URL the connection's sealed credential
 * names, and paths below it. The gateway renews it at the token endpoint
 * that same credential names, not at one a provider table knows.
 *
 * Neither host is real, so the gateway runs behind a recording forward
 * proxy that refuses every CONNECT: nothing leaves the machine, and each
 * place the gateway tried to reach is on the record. The stored token is
 * long expired, so a request the connection serves must first renew it
 * (a CONNECT to the token host), and a request it does not serve must not
 * touch the token at all.
 */
const MCP_HOST = "mcp.remote-e2e.example";
const TOKEN_HOST = "auth.remote-e2e.example";
const SERVER_URL = `https://${MCP_HOST}/mcp`;

const EXPIRED_REMOTE_MCP = {
  permitAll: true,
  appConnections: [
    {
      provider: "remote-mcp",
      label: "Remote e2e",
      credentials: {
        type: "remote_mcp",
        access_token: "e2e-mcp-stale",
        refresh_token: "e2e-mcp-rt-0",
        expires_at: 1,
        mcp_server_url: SERVER_URL,
        resource: SERVER_URL,
        token_endpoint: `https://${TOKEN_HOST}/token`,
        client_id: "e2e-client",
      },
      metadata: { mcp_server_url: SERVER_URL, name: "Remote e2e" },
    },
  ],
};

describe("a remote MCP server", () => {
  const run = async (
    cx: Parameters<Parameters<typeof scenario>[1]>[0],
    calls: readonly { authority: string; path: string }[],
  ) => {
    await cx.seed(EXPIRED_REMOTE_MCP);
    const proxy = await startForwardProxy();
    try {
      const gw = await cx.startGateway({
        env: { HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url },
      });
      for (const call of calls) {
        // The proxy refuses the way out, so the call itself fails. What the
        // gateway tried to reach on the way is what is read.
        await throughMitm(gw.origin, {
          ...call,
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
        }).catch(() => undefined);
      }
      return [...proxy.connects()];
    } finally {
      await proxy.close();
    }
  };

  scenario(
    "renews its token at the connection's own token endpoint",
    async (cx) => {
      const connects = await run(cx, [
        { authority: `${MCP_HOST}:443`, path: "/mcp" },
      ]);
      expect(connects).toContain(`${TOKEN_HOST}:443`);
      // Renewed first, then the call goes out.
      expect(connects.indexOf(`${TOKEN_HOST}:443`)).toBeLessThan(
        connects.lastIndexOf(`${MCP_HOST}:443`),
      );
    },
  );

  scenario("serves a path below the server's URL", async (cx) => {
    const connects = await run(cx, [
      { authority: `${MCP_HOST}:443`, path: "/mcp/messages" },
    ]);
    expect(connects).toContain(`${TOKEN_HOST}:443`);
  });

  scenario(
    "never touches the token for another path or another host",
    async (cx) => {
      const connects = await run(cx, [
        // Next to the server, not below it.
        { authority: `${MCP_HOST}:443`, path: "/mcpx" },
        { authority: `${MCP_HOST}:443`, path: "/" },
        { authority: `${MCP_HOST}:443`, path: "/other/mcp" },
        // The server's own path on another port of its host: another
        // service, which the token is not for.
        { authority: `${MCP_HOST}:8443`, path: "/mcp" },
        // The same path on a host the connection does not name.
        { authority: `other.remote-e2e.example:443`, path: "/mcp" },
      ]);
      expect(connects).not.toContain(`${TOKEN_HOST}:443`);
      // The calls themselves still went out, with nothing added.
      expect(connects).toContain(`${MCP_HOST}:443`);
    },
  );

  /**
   * The same server connected by the REAL `createConnection`, as the
   * sign-in's callback does: it writes the service's default permission,
   * and nothing here permits anything else. A new service is on no session
   * until a person adds it, so it is listed on the scenario's.
   */
  const connectedForReal = async (cx: Cx, proxyUrl: string) => {
    await cx.seed({ withApiKey: true });
    const gw = await cx.startGateway({
      env: { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl },
    });
    await useApiServices(cx, gw.origin);
    const { createConnection } =
      await import("@onecli/api/services/connection-service");
    const seeded = EXPIRED_REMOTE_MCP.appConnections[0];
    const connection = await createConnection(
      { workspaceId: cx.ids.vault },
      "remote-mcp",
      { ...seeded?.credentials },
      { metadata: { ...seeded?.metadata }, userId: cx.ids.user },
    );
    await listOn(cx.db.prisma, cx.ids.org, cx.ids.session, [
      { connection: connection.id },
    ]);
    await flushVaultCache(gw.origin, cx.ids.apiKey);
    return { gw, connection };
  };

  const callServer = (cx: Cx, gw: { origin: string; caPath: string }) =>
    throughMitm(gw.origin, {
      authority: `${MCP_HOST}:443`,
      path: "/mcp",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      token: cx.ids.sessionToken,
      caPath: gw.caPath,
    }).catch(() => undefined);

  const tokenRenewals = (connects: readonly string[]) =>
    connects.filter((authority) => authority === `${TOKEN_HOST}:443`).length;
  const callsOut = (connects: readonly string[]) =>
    connects.filter((authority) => authority === `${MCP_HOST}:443`).length;

  scenario(
    "a newly connected server is served by its default, with no PUT by anyone",
    async (cx) => {
      const proxy = await startForwardProxy();
      try {
        const { gw, connection } = await connectedForReal(cx, proxy.url);

        // One level for the whole server: no tool, no reads-or-writes split.
        const { getServicePermissions } =
          await import("@onecli/api/services/service-service");
        const start = await getServicePermissions(
          { userId: cx.ids.user, organizationId: cx.ids.org },
          connection.id,
        );
        expect(start.service).toBe("allow");
        expect(start.tools).toEqual([]);

        // Served: the token is renewed, then the call goes out.
        await callServer(cx, gw);
        expect(tokenRenewals(proxy.connects())).toBe(1);
        expect(callsOut(proxy.connects())).toBe(1);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "set to never, its token is withheld, and given again once allowed",
    async (cx) => {
      const proxy = await startForwardProxy();
      try {
        const { gw, connection } = await connectedForReal(cx, proxy.url);
        const { putServicePermissions } =
          await import("@onecli/api/services/service-service");
        const save = async (write: PermissionWrite) => {
          await putServicePermissions(
            { userId: cx.ids.user, organizationId: cx.ids.org },
            connection.id,
            write,
          );
          await flushVaultCache(gw.origin, cx.ids.apiKey);
        };

        // Never, for a whole service: the call goes out without it (as for
        // any app, see permission-never.test.ts), so the token is not even
        // renewed.
        await save({ service: "never", tools: [] });
        await callServer(cx, gw);
        expect(tokenRenewals(proxy.connects())).toBe(0);
        expect(callsOut(proxy.connects())).toBe(1);

        await save({ service: "allow", tools: [] });
        await callServer(cx, gw);
        expect(tokenRenewals(proxy.connects())).toBe(1);
        expect(callsOut(proxy.connects())).toBe(2);
      } finally {
        await proxy.close();
      }
    },
  );
});
