import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * A connected app's permissions set tool by tool, against requests its
 * catalog does not describe, end to end through the real binary.
 *
 * The field report: a Cloudflare service allowed only "Deploy Worker" could
 * not deploy, because wrangler's first call (`GET /client/v4/accounts`) is
 * not a catalog tool. Such a request is held for a person (never refused
 * outright, never silently allowed), while catalog tools the person did not
 * pick stay explicitly blocked. AWS keeps a terminal block
 * (`aws-permissions.test.ts`).
 *
 * Hermetic: Cloudflare's host is reached through a local forward proxy, and
 * every scenario ends with nothing having reached it.
 */
const HOLD_MS = 300;

const CF = "http://api.cloudflare.com/client/v4";

const cloudflareWorld: WorldSpec = {
  appConnections: [{ provider: "cloudflare" }],
  ...chooseTools("cloudflare", {
    allow: ["deploy_worker"],
    otherReads: "ask",
    otherWrites: "ask",
  }),
};

/** A gateway whose way out to Cloudflare is a local proxy that counts. */
const start = async (cx: Cx, world: WorldSpec) => {
  await cx.seed(world);
  const proxy = await startForwardProxy({
    respond: () => ({ status: 200, headers: {}, body: "{}" }),
  });
  const gw = await cx.startGateway({
    env: {
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      NO_PROXY: "127.0.0.1",
    },
  });
  return { gw, proxy };
};

describe("permissions tool by tool: a request no tool describes needs approval (wire-level)", () => {
  scenario(
    "an uncatalogued GET /accounts is held for approval, not refused or allowed",
    async (cx) => {
      const { gw, proxy } = await start(cx, {
        ...cloudflareWorld,
        withApiKey: true,
      });
      try {
        // Held: no response bytes until a person decides.
        const held = await startHeldRequest(
          gw.origin,
          { url: `${CF}/accounts`, token: cx.ids.sessionToken },
          HOLD_MS,
        );
        const approval = await waitForApproval(gw, cx.ids.apiKey);
        expect(approval.url).toContain("/client/v4/accounts");

        // Denied, so nothing leaves.
        await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
        const res = await held.response;
        expect(res.status).toBe(403);
        expect(res.json()).toMatchObject({
          error: "manual_approval_denied",
          approval_id: approval.id,
        });
        expect(proxy.requests()).toHaveLength(0);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "a catalog tool the person did not pick stays blocked",
    async (cx) => {
      const { gw, proxy } = await start(cx, cloudflareWorld);
      try {
        const res = await throughProxy(gw.origin, {
          method: "DELETE",
          url: `${CF}/accounts/acc1/workers/scripts/app`,
          token: cx.ids.sessionToken,
        });

        // An explicit Never beats the hold: it is never one click away.
        expect(res.status).toBe(403);
        expect(res.json()).toMatchObject({
          error: "blocked_by_policy",
          rule_name: "Permission delete_worker",
        });
        expect(proxy.requests()).toHaveLength(0);
      } finally {
        await proxy.close();
      }
    },
  );
});
