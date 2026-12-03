import { describe, expect } from "vitest";

import { startForwardProxy } from "../src/forward-proxy.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The request log names every item a request carried, by id, and the
 * credential that made it. Read back from `request_logs` after the gateway
 * flushed (a clean exit drains the telemetry channel).
 *
 * The drop counter and the 50 ms wait are proven in Rust
 * (`telemetry::core` tests): the binary exposes no counter to read.
 */
const SECRET = "sk-e2e-audit-value-7f3a";
const APP_KEY = "hr-e2e-audit-key-91c2";

/** Every row of this test's workspace, as Postgres renders it in full. */
const rowsOf = async (cx: Cx) =>
  cx.db.prisma.$queryRawUnsafe<
    Array<{
      host: string;
      item_ids: string[];
      credential_id: string | null;
      vault_id: string;
      decision: string | null;
      /** `item_ids = '{}'` in SQL: true only for an empty, non-NULL array. */
      items_empty: boolean | null;
      whole: string;
    }>
  >(
    `SELECT host, item_ids, credential_id, vault_id, decision,
            item_ids = '{}' AS items_empty, to_jsonb(r)::text AS whole
       FROM request_logs r WHERE vault_id = $1 ORDER BY created_at`,
    cx.ids.workspace,
  );

describe("injection audit", () => {
  scenario(
    "a secret and an app connection are named by id, never by value",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        grantAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
        appConnections: [
          {
            provider: "heyreach",
            label: "heyreach-audit",
            credentials: { access_token: APP_KEY, apiKey: APP_KEY },
          },
        ],
      });
      const proxy = await startForwardProxy();
      try {
        const gw = await cx.startGateway({
          env: {
            HTTP_PROXY: proxy.url,
            HTTPS_PROXY: proxy.url,
            NO_PROXY: "127.0.0.1",
          },
        });
        const secretRes = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token: cx.ids.agentToken,
        });
        expect(secretRes.status).toBe(200);
        const appRes = await throughProxy(gw.origin, {
          url: "http://api.heyreach.io/api/public/auth/CheckApiKey",
          token: cx.ids.agentToken,
          timeoutMs: 30_000,
        });
        expect(appRes.status).toBe(200);
        // Both values really went out: the rows below are about real
        // injections, not requests that carried nothing.
        const [seen] = await upstream.waitForRequests(1);
        expect(seen?.header("x-test-key")).toBe(SECRET);
        expect(proxy.requests()[0]?.header("x-api-key")).toBe(APP_KEY);
        expect((await gw.terminate()).code).toBe(0);
      } finally {
        await proxy.close();
      }

      const rows = await rowsOf(cx);
      expect(rows.map((r) => r.host)).toEqual([
        expect.stringContaining("127.0.0.1"),
        expect.stringContaining("api.heyreach.io"),
      ]);
      const [secretRow, appRow] = rows;
      expect(secretRow).toMatchObject({
        item_ids: [`${cx.ids.workspace}-sec-0`],
        credential_id: cx.ids.agent,
        vault_id: cx.ids.workspace,
        decision: "allowed",
      });
      expect(appRow).toMatchObject({
        item_ids: [`${cx.ids.workspace}-conn-0`],
        credential_id: cx.ids.agent,
        vault_id: cx.ids.workspace,
        decision: "allowed",
      });
      // No column and no extra_data key holds a value or the agent token.
      for (const row of rows) {
        for (const needle of [SECRET, APP_KEY, cx.ids.agentToken]) {
          expect(row.whole).not.toContain(needle);
        }
      }
    },
  );

  scenario("a blocked request records the decision and no item", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      grantAll: true,
      secrets: [
        { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
      ],
      rules: [
        {
          name: "block-local",
          action: "block",
          targets: [{ hostPattern: "127.0.0.1" }],
        },
      ],
    });
    const gw = await cx.startGateway();
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(res.status).toBe(403);
    expect((await gw.terminate()).code).toBe(0);

    const rows = await rowsOf(cx);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      item_ids: [],
      credential_id: cx.ids.agent,
      decision: "blocked",
    });
    // Postgres says empty, not NULL (NULL = '{}' would be NULL here).
    expect(rows[0]?.items_empty).toBe(true);
    expect(rows[0]?.whole).not.toContain(SECRET);
    expect(rows[0]?.whole).not.toContain(cx.ids.agentToken);
    // Nothing reached the upstream: the block came first.
    expect(upstream.requests()).toHaveLength(0);
  });

  const lastUsedOf = async (cx: Cx, id: string) => {
    const [row] = await cx.db.prisma.$queryRawUnsafe<
      Array<{ last_used_at: Date | null }>
    >(`SELECT last_used_at FROM secrets WHERE id = $1`, id);
    return row?.last_used_at ?? null;
  };

  scenario("an item's last use is written once within the hour", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      grantAll: true,
      secrets: [
        { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
      ],
    });
    const id = `${cx.ids.workspace}-sec-0`;
    expect(await lastUsedOf(cx, id)).toBeNull();

    const first = await cx.startGateway();
    const res = await throughProxy(first.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(res.status).toBe(200);
    expect((await first.terminate()).code).toBe(0);
    const stamped = await lastUsedOf(cx, id);
    expect(stamped).not.toBeNull();

    // A second use within the hour, one that really injected, writes
    // nothing new.
    const second = await cx.startGateway();
    const again = await throughProxy(second.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(again.status).toBe(200);
    const seen = await upstream.waitForRequests(2);
    expect(seen[1]?.header("x-test-key")).toBe(SECRET);
    expect((await second.terminate()).code).toBe(0);
    expect(await lastUsedOf(cx, id)).toEqual(stamped);
  });

  scenario(
    "a turned-off item is not injected, and the request goes out without it",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        grantAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      await cx.db.prisma.$executeRawUnsafe(
        `UPDATE secrets SET enabled = false WHERE id = $1`,
        `${cx.ids.workspace}-sec-0`,
      );
      const gw = await cx.startGateway();
      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.agentToken,
      });
      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBeUndefined();
      expect((await gw.terminate()).code).toBe(0);
      expect(await lastUsedOf(cx, `${cx.ids.workspace}-sec-0`)).toBeNull();
    },
  );
});
