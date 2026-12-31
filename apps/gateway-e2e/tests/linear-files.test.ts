import { describe, expect } from "vitest";

import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import {
  startForwardProxy,
  type ForwardProxy,
  type ForwardProxyOptions,
} from "../src/forward-proxy.js";
import type { HttpResponse } from "../src/http.js";
import { throughProxy, type ProxyRequestOptions } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * Linear's uploaded files, through the real binary. They are served from
 * `uploads.linear.app` and take the same token as the API. These scenes pin
 * where that token goes and where it does not, and which permission decides a
 * download.
 *
 * As in credential-refresh.test.ts, a local forward proxy records what the
 * gateway sends on, so nothing reaches Linear.
 */

const TOKEN = "lin_oauth_e2e";
const FILE = "/org-e2e/file-e2e/version-e2e";
const UPLOADS = `http://uploads.linear.app${FILE}`;
const STORAGE = "http://storage.googleapis.com/bucket-e2e/file-e2e";

const linear = {
  appConnections: [
    {
      provider: "linear",
      credentials: { access_token: TOKEN, token_type: "Bearer" },
    },
  ],
} satisfies WorldSpec;

type Send = (request: Omit<ProxyRequestOptions, "token">) => Promise<{
  res: HttpResponse;
  /** The Authorization of each request that left the gateway for it. */
  sent: (string | undefined)[];
}>;

const throughGateway = async (
  cx: Cx,
  body: (send: Send) => Promise<void>,
  options?: ForwardProxyOptions,
): Promise<void> => {
  const proxy: ForwardProxy = await startForwardProxy(options);
  try {
    const gw = await cx.startGateway({
      env: {
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1",
      },
    });
    await body(async (request) => {
      const before = proxy.requests().length;
      const res = await throughProxy(gw.origin, {
        timeoutMs: 30_000,
        ...request,
        token: cx.ids.sessionToken,
      });
      const sent = proxy
        .requests()
        .slice(before)
        .map((r) => r.header("authorization"));
      return { res, sent };
    });
  } finally {
    await proxy.close();
  }
};

describe("Linear files", () => {
  scenario(
    "a download carries the Linear token, and a host that looks like it gets none",
    async (cx) => {
      await cx.seed({ ...linear, permitAll: true });
      await throughGateway(cx, async (send) => {
        expect((await send({ url: UPLOADS })).sent).toEqual([
          `Bearer ${TOKEN}`,
        ]);
        for (const host of [
          "uploads.linear.app.example.com",
          "evil-uploads.linear.app",
          "linear.app",
        ]) {
          const { sent } = await send({ url: `http://${host}${FILE}` });
          expect(sent, host).toEqual([undefined]);
        }
      });
    },
  );

  scenario("a session that does not list Linear sends no token", async (cx) => {
    await cx.seed({ ...linear, permitAll: true, lists: "none" });
    await throughGateway(cx, async (send) => {
      expect((await send({ url: UPLOADS })).sent).toEqual([undefined]);
    });
  });

  scenario("a redirect is handed back, and the token stays", async (cx) => {
    await cx.seed({ ...linear, permitAll: true });
    await throughGateway(
      cx,
      async (send) => {
        const first = await send({ url: UPLOADS });
        expect(first.res.status).toBe(302);
        expect(first.res.header("location")).toBe(STORAGE);
        // One request left the gateway: it did not follow the redirect.
        expect(first.sent).toEqual([`Bearer ${TOKEN}`]);
        expect((await send({ url: STORAGE })).sent).toEqual([undefined]);
      },
      {
        respond: ({ url }) =>
          url === UPLOADS
            ? { status: 302, headers: { location: STORAGE } }
            : { status: 200 },
      },
    );
  });

  scenario("the file tool's own level decides a download", async (cx) => {
    await cx.seed({
      ...linear,
      ...chooseTools("linear", {
        allow: ["download_file"],
        otherReads: "never",
        otherWrites: "never",
      }),
    });
    await throughGateway(cx, async (send) => {
      expect((await send({ url: UPLOADS })).sent).toEqual([`Bearer ${TOKEN}`]);
      const put = await send({ method: "PUT", url: UPLOADS, body: "x" });
      expect(put.res.status).toBe(403);
      expect(put.sent).toEqual([]);
    });
  });

  // Permissions saved before the catalog had the file tool hold no row for
  // it. Nobody's agents may start to download on that alone.
  for (const [otherReads, error] of [
    ["never", "blocked_by_policy"],
    ["ask", "approval_pending"],
  ] as const) {
    scenario(
      `permissions saved before the file tool: other reads at ${otherReads} decides`,
      async (cx) => {
        await cx.seed({
          ...linear,
          ...chooseTools("linear", {
            allow: ["list_issues", "get_issue"],
            otherReads,
            otherWrites: "allow",
          }),
        });
        const { count } = await cx.db.prisma.policyRuleV2.deleteMany({
          where: {
            workspaceId: cx.ids.vault,
            name: "Permission download_file",
          },
        });
        expect(count).toBeGreaterThan(0);
        await throughGateway(cx, async (send) => {
          const { res, sent } = await send({ url: UPLOADS });
          expect(res.status).toBe(403);
          expect(res.json()).toMatchObject({ error });
          expect(sent).toEqual([]);
        });
      },
    );
  }
});
