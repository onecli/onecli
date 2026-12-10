import { describe, expect } from "vitest";

import { useApiServices, vaultProfileOf } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import { savePermissions } from "../src/permissions.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * A vault's permissions, as every session of the vault meets them, through
 * the real binary. The permissions are written by the REAL permission
 * service.
 *
 * - A key the vault allows is injected. Once the vault says never, the key
 *   is not injected and the call goes out without it, for a session that
 *   lists the key all the same: the list never loosens the vault.
 * - A vault whose access record lost its link is refused at connect (407):
 *   fail closed.
 *
 * Hermetic: the upstream is a local stub.
 */
const SECRET = "sk-e2e-vault-permission-value";

const WORLD = {
  withApiKey: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

const flush = (cx: Cx, origin: string) =>
  flushVaultCache(origin, cx.ids.apiKey);

describe("a vault's permissions (wire-level)", () => {
  scenario(
    "injects what the vault allows, and never sends a key at never",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(WORLD);
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      const secret = {
        table: "secret" as const,
        id: `${cx.ids.vault}-sec-0`,
      };

      await savePermissions(cx, cx.ids.vault, secret, {
        service: "allow",
        tools: [],
      });
      await flush(cx, gw.origin);
      const allowed = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(allowed.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);

      await savePermissions(cx, cx.ids.vault, secret, {
        service: "never",
        tools: [],
      });
      await flush(cx, gw.origin);
      // A key at never is never handed to a session, and it governs only
      // itself: the call goes out without it rather than being refused.
      const bare = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(bare.status).toBe(200);
      const [, second] = await upstream.waitForRequests(2);
      expect(second?.header("x-test-key")).toBeUndefined();

      // Terminating runs the final telemetry flush. Every row names the
      // session and its vault. The bare call carried no credential, so
      // only the injected request is logged.
      expect((await gw.terminate()).code).toBe(0);
      const rows = await cx.db.prisma.requestLog.findMany({
        where: { agentSessionId: cx.ids.session },
        orderBy: { createdAt: "asc" },
      });
      expect(rows.map((r) => [r.status, r.workspaceId, r.serviceIds])).toEqual([
        [200, cx.ids.vault, [secret.id]],
      ]);
    },
  );

  scenario("a broken profile link is refused at connect", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({ ...WORLD, permitAll: true });
    const gw = await cx.startGateway();
    // Written by hand: the API never leaves a vault without its access
    // record, and the gateway must fail closed if one ever is.
    await cx.db.prisma.accessProfileVault.deleteMany({
      where: { profileId: await vaultProfileOf(cx, cx.ids.vault) },
    });
    await flush(cx, gw.origin);
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });
    expect(res.status).toBe(407);
    expect(upstream.requests()).toHaveLength(0);
  });
});
