import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { throughMitm } from "../src/mitm.js";
import { keepRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/** Reads as issue 1 of a/b; the dot segments resolve it to c/d#2. Sent raw
 *  in absolute form: a URL-parsing client (undici, fetch) would resolve them
 *  before the gateway ever sees them. */
const DOTTED = "/repos/a/b/issues/1/%2e%2e/%2e%2e/%2e%2e/%2e%2e/c/d/issues/2";
const RESOLVED = "/repos/c/d/issues/2";

const approvalWorld = (host: string) => ({
  withApiKey: true,
  rules: [
    {
      name: "writes need approval",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: host }],
    },
  ],
});

/**
 * A held change to an existing record leads its card with a link to that
 * record, built by the gateway from the request's own API host and path.
 * Every held request here is DENIED unless it targets the local stub, so
 * nothing reaches a real service.
 */
describe("record links on approval cards (wire-level)", () => {
  scenario(
    "a held GitHub issue edit leads with a link to the issue",
    async (cx) => {
      await cx.seed(approvalWorld("api.github.com"));
      const gw = await cx.startGateway();

      const answer = await throughMitm(gw.origin, {
        authority: "api.github.com:443",
        path: "/repos/acme/web/issues/42",
        method: "PATCH",
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "closed" }),
      });
      // Kept for a person: the agent is told at once, and the card waits.
      expect(answer.status).toBe(403);
      expect(answer.json()).toMatchObject({ error: "approval_pending" });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.summary?.details[0]).toEqual({
        label: "Issue",
        value: "acme/web#42",
        url: "https://github.com/acme/web/issues/42",
      });

      expect(
        row.summary?.details.filter((detail) => detail.label === "Issue"),
      ).toHaveLength(1);
      expect(
        row.summary?.details.filter(
          (detail) => detail.value === "42" || detail.value === "acme/web#42",
        ),
      ).toHaveLength(1);
      expect(row.summary?.details).toContainEqual({
        label: "Endpoint",
        value: "/repos/acme/web/issues/42",
      });

      const denied = await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect(denied.status).toBe(200);
    },
  );

  // The reviewer approves the path the request goes out on, never the one it
  // was written with, which seems to name another record.
  scenario("a dotted path is shown and sent resolved", async (cx) => {
    const upstream = await cx.upstreamTls();
    upstream.respond({ status: 200, body: "{}" });
    await cx.seed(approvalWorld("127.0.0.1"));
    const gw = await cx.startGateway();

    const kept = await keepRequest(gw.origin, {
      method: "PATCH",
      url: `https://${upstream.authority}${DOTTED}`,
      token: cx.ids.sessionToken,
      body: "{}",
    });
    const row = await waitForApproval(gw, cx.ids.apiKey);
    expect(row.url).toBe(`https://${upstream.authority}${RESOLVED}`);

    await decideApproval(gw, cx.ids.apiKey, row.id, "approve");
    await kept.collect();
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.url).toBe(RESOLVED);
  });

  scenario(
    "so a dotted GitHub path links to the record it goes to",
    async (cx) => {
      await cx.seed(approvalWorld("api.github.com"));
      const gw = await cx.startGateway();

      const kept = await keepRequest(gw.origin, {
        method: "PATCH",
        url: `https://api.github.com${DOTTED}`,
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "closed" }),
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.url).toBe(`https://api.github.com${RESOLVED}`);
      expect(row.summary?.details[0]).toEqual({
        label: "Issue",
        value: "c/d#2",
        url: "https://github.com/c/d/issues/2",
      });

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
    },
  );
});
