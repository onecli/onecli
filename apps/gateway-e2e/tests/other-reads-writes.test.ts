import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { keepRequest, startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * Other reads and other writes, end to end through the real binary: what
 * happens to a request no tool of the app describes, with reads and writes
 * at different levels. The rows are the product's own (`chooseTools`):
 * a row for every tool of the catalog, then the stricter of the two levels
 * narrowed to its methods, then the other with no method.
 *
 * The field report: a GitHub service set tool by tool held `GET
 * /installation/repositories` for approval, because the catalog does not
 * list it. With other reads allowed, an unlisted GET passes, an unlisted
 * POST still asks, and a catalog tool the person did not pick stays
 * blocked.
 *
 * Hermetic: an ALLOWED request is forwarded to a local forward proxy that
 * records it (nothing leaves the machine), the same pattern as
 * navan.test.ts; held requests are DENIED, and blocks never egress.
 */
const HOLD_MS = 300;
const GH = "http://api.github.com";

const world = (otherReads: "allow" | "ask"): WorldSpec => ({
  appConnections: [{ provider: "github-app", label: "acme" }],
  ...chooseTools("github-app", {
    allow: ["get_repo"],
    otherReads,
    otherWrites: "ask",
  }),
});

describe("permissions tool by tool: other reads and other writes (wire-level)", () => {
  scenario(
    "other reads allowed: an unlisted GET passes without approval",
    async (cx) => {
      await cx.seed(world("allow"));
      const proxy = await startForwardProxy();
      try {
        const gw = await cx.startGateway({
          env: {
            HTTP_PROXY: proxy.url,
            HTTPS_PROXY: proxy.url,
            NO_PROXY: "127.0.0.1",
          },
        });
        const res = await throughProxy(gw.origin, {
          url: `${GH}/installation/repositories`,
          token: cx.ids.sessionToken,
          timeoutMs: 30_000,
        });
        // Forwarded straight away: not held, not refused.
        expect(res.status).toBe(200);
        expect(proxy.requests().map((r) => r.url)).toEqual([
          `${GH}/installation/repositories`,
        ]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario("other writes asking: an unlisted POST is held", async (cx) => {
    await cx.seed({ ...world("allow"), withApiKey: true });
    const gw = await cx.startGateway();

    const held = await keepRequest(gw.origin, {
      method: "POST",
      url: `${GH}/repos/acme/web/labels`,
      token: cx.ids.sessionToken,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "e2e" }),
    });
    const approval = await waitForApproval(gw, cx.ids.apiKey);
    expect(approval.url).toContain("/repos/acme/web/labels");
    await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
    expect((await held.collect()).status).toBe(403);
  });

  scenario(
    "a catalog tool the person did not pick stays blocked, even as a GET",
    async (cx) => {
      await cx.seed(world("allow"));
      const gw = await cx.startGateway();

      // search is a catalog GET the person left on never: its own row
      // comes before the row that allows other reads.
      const res = await throughProxy(gw.origin, {
        url: `${GH}/search/code?q=e2e`,
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "Permission search",
      });
    },
  );

  scenario(
    "read tools asking, other reads asking: an unlisted GET is held",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "github-app", label: "acme" }],
        ...chooseTools("github-app", {
          ask: ["get_repo"],
          otherReads: "ask",
          otherWrites: "allow",
        }),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await keepRequest(gw.origin, {
        url: `${GH}/installation/repositories`,
        token: cx.ids.sessionToken,
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.url).toContain("/installation/repositories");
      await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
      expect((await held.collect()).status).toBe(403);
    },
  );

  scenario(
    "other writes asking: an allowed write tool is not held",
    async (cx) => {
      // create_issue is a POST with a row of its own at allow, before the
      // row that holds every other write.
      await cx.seed({
        appConnections: [{ provider: "github-app", label: "acme" }],
        ...chooseTools("github-app", {
          allow: ["get_repo", "create_issue"],
          otherReads: "allow",
          otherWrites: "ask",
        }),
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
        const res = await throughProxy(gw.origin, {
          method: "POST",
          url: `${GH}/repos/acme/web/issues`,
          token: cx.ids.sessionToken,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "e2e" }),
          timeoutMs: 30_000,
        });
        // Forwarded straight away: not held, not refused.
        expect(res.status).toBe(200);
        expect(proxy.requests().map((r) => r.url)).toEqual([
          `${GH}/repos/acme/web/issues`,
        ]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "a narrow tool asking under a broad one allowed: its own level holds the call",
    async (cx) => {
      // get_repo is /repos/*/*, so it describes the pull requests too, and
      // it is named first here. Only the narrower tool asks, so a held call
      // means its row is stored first.
      await cx.seed({
        appConnections: [{ provider: "github-app", label: "acme" }],
        ...chooseTools("github-app", {
          allow: ["get_repo"],
          ask: ["list_pulls"],
          otherReads: "allow",
          otherWrites: "never",
        }),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await keepRequest(gw.origin, {
        url: `${GH}/repos/acme/web/pulls`,
        token: cx.ids.sessionToken,
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.url).toContain("/repos/acme/web/pulls");
      // Two tools describe the call, so the card offers no Always allow.
      expect(approval.alwaysAllowTool ?? null).toBeNull();
      await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
      expect((await held.collect()).status).toBe(403);
    },
  );

  scenario("other reads asking: an unlisted GET is held", async (cx) => {
    await cx.seed({ ...world("ask"), withApiKey: true });
    const gw = await cx.startGateway();

    const held = await keepRequest(gw.origin, {
      url: `${GH}/installation/repositories`,
      token: cx.ids.sessionToken,
    });
    const approval = await waitForApproval(gw, cx.ids.apiKey);
    expect(approval.url).toContain("/installation/repositories");
    await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
    expect((await held.collect()).status).toBe(403);
  });

  scenario(
    "other reads never, other writes asking: an unlisted GET is refused by the row for reads",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "github-app", label: "acme" }],
        ...chooseTools("github-app", {
          otherReads: "never",
          otherWrites: "ask",
        }),
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: `${GH}/installation/repositories`,
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "Permission other reads",
      });
    },
  );
});

describe("a read that returns a secret always asks (wire-level)", () => {
  // GitHub's secret scanning alerts carry the leaked secret in clear text.
  // `get_repo` (`/repos/*/*`) and other reads both reach them, so the
  // gateway holds them whatever the permission allows.
  const ALERTS = `${GH}/repos/acme/web/secret-scanning/alerts`;
  const WHY = "Secret scanning alerts include the leaked secret in clear text";

  scenario(
    "a GitHub service with get_repo and other reads allowed holds it, and the card says why",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "github", label: "acme" }],
        ...chooseTools("github", {
          allow: ["get_repo"],
          otherReads: "allow",
          otherWrites: "ask",
        }),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        { url: ALERTS, token: cx.ids.sessionToken },
        HOLD_MS,
      );
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.url).toContain("/secret-scanning/alerts");
      expect(approval.summary?.details).toContainEqual({
        label: "Why it asks",
        value: WHY,
      });
      await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "a service allowed whole asks too, and an approval forwards it",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "github-app", label: "acme" }],
        connectionPermissions: { service: "allow", tools: [] },
        withApiKey: true,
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
        const held = await startHeldRequest(
          gw.origin,
          { url: ALERTS, token: cx.ids.sessionToken },
          HOLD_MS,
        );
        expect(proxy.requests()).toEqual([]);
        const approval = await waitForApproval(gw, cx.ids.apiKey);
        await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");
        expect((await held.response).status).toBe(200);
        expect(proxy.requests().map((r) => r.url)).toEqual([ALERTS]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario("a rule that blocks it still blocks it", async (cx) => {
    await cx.seed({
      appConnections: [{ provider: "github-app", label: "acme" }],
      rules: [
        {
          name: "no secret scanning",
          action: "block",
          identities: ["vault"],
          targets: [
            {
              hostPattern: "api.github.com",
              pathPattern: "/repos/*/*/secret-scanning/*",
            },
          ],
        },
      ],
      connectionPermissions: chooseTools("github-app", {
        allow: ["get_repo"],
        otherReads: "ask",
        otherWrites: "ask",
      }).connectionPermissions,
    });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: ALERTS,
      token: cx.ids.sessionToken,
    });
    expect(res.status).toBe(403);
    expect(res.json()).toMatchObject({
      error: "blocked_by_policy",
      rule_name: "no secret scanning",
    });
  });
});
