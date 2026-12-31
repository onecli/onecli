import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { keepRequest } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

const approvalWorld = (host: string) => ({
  withApiKey: true,
  rules: [
    {
      name: "review writes",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: host }],
    },
  ],
});

/** The buffered telemetry writer is asynchronous, including on denial. */
const waitForLog = async (
  cx: Cx,
  approvalId: string,
  decision: "approval_pending" | "approval_denied",
) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const rows = await cx.db.prisma.requestLog.findMany({
      where: { extraData: { path: ["approval_id"], equals: approvalId } },
    });
    const row = rows[0];
    const extra = row?.extraData;
    if (
      row &&
      extra &&
      typeof extra === "object" &&
      "decision" in extra &&
      extra.decision === decision
    ) {
      expect(rows).toHaveLength(1);
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no ${decision} request log for ${approvalId}`);
};

describe("generic approval cards over the wire", () => {
  scenario(
    "a dedicated Zoom card keeps its telemetry classification",
    async (cx) => {
      await cx.seed({
        ...approvalWorld("api.zoom.us"),
        appConnections: [
          {
            provider: "zoom",
            label: "hermetic@example.test",
            credentials: {
              access_token: "e2e-zoom-token",
              refresh_token: "e2e-zoom-refresh",
              token_type: "Bearer",
              expires_at: 4_102_444_800,
            },
          },
        ],
      });
      const gw = await cx.startGateway();
      // Plain HTTP avoids record enrichment. Denial prevents provider access.
      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: "http://api.zoom.us/v2/users/me/meetings",
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic: "Hermetic review", duration: 30 }),
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.summary?.kind).toBe("event");
      const pending = await waitForLog(cx, approval.id, "approval_pending");
      expect(pending.extraData).toMatchObject({ card: "dedicated" });
      await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
      expect((await kept.collect()).status).toBe(403);
      const denied = await waitForLog(cx, approval.id, "approval_denied");
      expect(denied.id).toBe(pending.id);
      expect(denied.extraData).toMatchObject({ card: "dedicated" });
    },
  );
  scenario(
    "multipart stays opaque and raw body masks credentials",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(approvalWorld("127.0.0.1"));
      const gw = await cx.startGateway();
      const password = "multipart-secret-sentinel";
      const body = `--E2E\r\nContent-Disposition: form-data; name="password"\r\n\r\n${password}\r\n--E2E--\r\n`;
      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: upstream.url("/v1/uploads"),
        token: cx.ids.sessionToken,
        headers: { "content-type": "multipart/form-data; boundary=E2E" },
        body,
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.summary?.details).toContainEqual({
        label: "Body",
        value: `multipart form, ${String(Buffer.byteLength(body))} B`,
      });
      expect(JSON.stringify(approval.summary)).not.toContain(password);

      // control.ts intentionally exposes only the typed readable-card fields.
      // Inspect the raw poll payload as unknown, without inventing a wire type.
      const response = await fetch(`${gw.origin}/v1/approvals/pending`, {
        headers: { authorization: `Bearer ${cx.ids.apiKey}` },
      });
      expect(response.status).toBe(200);
      const payload: unknown = await response.json();
      expect(payload).toMatchObject({
        requests: [
          {
            id: approval.id,
            rawBody: { text: expect.stringContaining("***") },
          },
        ],
      });
      expect(JSON.stringify(payload)).not.toContain(password);
      expect(upstream.requests()).toHaveLength(0);

      const pending = await waitForLog(cx, approval.id, "approval_pending");
      expect(pending.extraData).toMatchObject({ card: "generic" });
      expect(
        (await decideApproval(gw, cx.ids.apiKey, approval.id, "deny")).status,
      ).toBe(200);
      expect((await kept.collect()).status).toBe(403);
      const denied = await waitForLog(cx, approval.id, "approval_denied");
      expect(denied.id).toBe(pending.id);
      expect(denied.extraData).toMatchObject({ card: "generic" });
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a credential injected as a query parameter is not on the card, and reaches the upstream once approved",
    async (cx) => {
      const upstream = await cx.upstream();
      const injected = "injected-query-sentinel";
      await cx.seed({
        ...approvalWorld("127.0.0.1"),
        permitAll: true,
        secrets: [
          {
            hostPattern: "127.0.0.1",
            value: injected,
            paramName: "key",
          },
        ],
      });
      const gw = await cx.startGateway();
      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: upstream.url("/v1/notes?topic=e2e"),
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      // The card shows the request as the agent sent it, before injection.
      expect(new URL(approval.url).pathname).toBe("/v1/notes");
      expect(new URL(approval.url).search).toBe("?topic=e2e");
      const response = await fetch(`${gw.origin}/v1/approvals/pending`, {
        headers: { authorization: `Bearer ${cx.ids.apiKey}` },
      });
      expect(JSON.stringify(await response.json())).not.toContain(injected);
      expect(upstream.requests()).toHaveLength(0);

      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");
      expect((await kept.collect()).status).toBe(200);
      const seen = upstream.requests();
      expect(seen).toHaveLength(1);
      const sent = new URL(seen[0]?.url ?? "/", "http://upstream");
      expect(sent.searchParams.get("key")).toBe(injected);
      expect(sent.searchParams.get("topic")).toBe("e2e");
    },
  );

  scenario(
    "query credentials are masked while safe query values remain visible",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(approvalWorld("127.0.0.1"));
      const gw = await cx.startGateway();
      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: upstream.url(
          "/v1/search?password=query-password-sentinel&api_key=query-key-sentinel&query=red%20shoes",
        ),
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      expect(approval.summary?.details).toContainEqual({
        label: "Query",
        value: "red shoes",
      });
      expect(approval.summary?.details).toContainEqual({
        label: "Password",
        value: "***",
      });
      expect(approval.summary?.details).toContainEqual({
        label: "Api key",
        value: "***",
      });
      const summary = JSON.stringify(approval.summary);
      expect(summary).toContain("***");
      expect(summary).not.toContain("query-password-sentinel");
      expect(summary).not.toContain("query-key-sentinel");
      await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
      expect((await kept.collect()).status).toBe(403);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a URL in a body shows no credential to the person, and the upstream gets it whole",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(approvalWorld("127.0.0.1"));
      const gw = await cx.startGateway();
      const secret = "url-key-sentinel";
      const body = JSON.stringify({
        name: "sync",
        callback: `https://hooks.example.com/in?page=2&key=${secret}`,
      });
      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: upstream.url("/v1/webhooks"),
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        body,
      });
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      const shown = "https://hooks.example.com/in?page=2&key=***";
      expect(approval.summary?.details).toContainEqual({
        label: "Callback",
        value: shown,
      });
      const response = await fetch(`${gw.origin}/v1/approvals/pending`, {
        headers: { authorization: `Bearer ${cx.ids.apiKey}` },
      });
      const payload: unknown = await response.json();
      expect(payload).toMatchObject({
        requests: [
          {
            rawBody: { text: expect.stringContaining(shown), redacted: true },
          },
        ],
      });
      expect(JSON.stringify(payload)).not.toContain(secret);

      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");
      expect((await kept.collect()).status).toBe(200);
      expect(upstream.requests().map((r) => r.body)).toEqual([body]);
    },
  );
});
