import { describe, expect } from "vitest";

import { DOOR_ENV, DOOR_SECRET, useApiServices } from "../src/api.js";
import { decideApproval, waitForApproval } from "../src/control.js";
import { compiledGrantStack, type WorldSpec } from "../src/fixtures.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * "Always allow" end to end through the real binary: what the pending row
 * names, since every card surface (web, Slack, the API's write path) offers
 * Always allow only when the row names a `grantTool` to flip.
 *
 * - An Attio update held by a customized grant that asks for "Update record"
 *   names that tool, on the connection that won injection, and the grant
 *   row's logical id as `ruleId`.
 * - Attio's assert (`PUT .../records?matching_attribute=`) names its own
 *   "Create or update record" tool, never "Update record": it can create.
 * - A request held by the grant's "all other writes" catch-all names none.
 * - A Linear GraphQL mutation (every operation is `POST /graphql`) names none,
 *   so a click can never flip an operation the card did not show.
 * - An ORGANIZATION rule that holds names neither a tool nor its id: every
 *   workspace member reads the row.
 * - The whole click, end to end: the control plane's real Always allow
 *   service flips the tool in the agent's grant, the held request is
 *   released, and the agent's next update goes through without a card.
 *
 * Hermetic: a held request is DENIED, or (in the round trip) forwarded to a
 * local forward proxy standing in for api.attio.com, so nothing egresses.
 */
const HOLD_MS = 300;

const ATTIO = "http://api.attio.com/v2";

const attioWorld = (ask: string[]): WorldSpec => ({
  appConnections: [{ provider: "attio" }],
  rules: compiledGrantStack("attio", [], { ask, otherWrites: "ask" }),
});

describe("always allow: what the pending row names (wire-level)", () => {
  scenario(
    "an Attio update held by the grant's 'Update record' row names that tool and the row",
    async (cx) => {
      await cx.seed({
        ...attioWorld(["update_record", "upsert_record"]),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/4f9c2d1e`,
          token: cx.ids.agentToken,
          body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.grantTool).toEqual({
        connectionId: `${cx.ids.workspace}-conn-0`,
        toolId: "update_record",
      });
      expect(row.ruleId).toEqual(expect.any(String));

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "Attio's assert names 'Create or update record', never 'Update record'",
    async (cx) => {
      await cx.seed({
        ...attioWorld(["update_record", "upsert_record"]),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "PUT",
          url: `${ATTIO}/objects/people/records?matching_attribute=email_addresses`,
          token: cx.ids.agentToken,
          body: JSON.stringify({
            data: { values: { email_addresses: ["alex@example.com"] } },
          }),
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.grantTool?.toolId).toBe("upsert_record");

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "a request held by the 'all other writes' catch-all names no tool",
    async (cx) => {
      // A write no Attio catalog tool describes: it passes the grant's
      // listed rows and its blocked complement, and the tool-less
      // "all other writes" row holds it.
      await cx.seed({ ...attioWorld(["update_record"]), withApiKey: true });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "POST",
          url: `${ATTIO}/objects/people/attributes`,
          token: cx.ids.agentToken,
          body: "{}",
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.grantTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "a Linear GraphQL mutation names no tool, though the grant asks for one",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "linear" }],
        rules: compiledGrantStack("linear", [], {
          ask: ["create_issue", "delete_issue"],
          otherWrites: "ask",
        }),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "POST",
          url: "http://api.linear.app/graphql",
          token: cx.ids.agentToken,
          body: JSON.stringify({
            query: "mutation { issueCreate(input: {}) { success } }",
          }),
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.grantTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "an organization rule that holds names neither a tool nor its id",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "attio" }],
        rules: [
          {
            name: "org-asks-attio-writes",
            scope: "organization",
            action: "allow",
            requireApproval: true,
            targets: [{ kind: "network", hostPattern: "api.attio.com" }],
          },
        ],
        grantAll: true,
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/4f9c2d1e`,
          token: cx.ids.agentToken,
          body: "{}",
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.ruleId ?? null).toBeNull();
      expect(row.grantTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "the click end to end: the grant flips, the held update is released, the next one needs no card",
    async (cx) => {
      const proxy = await startForwardProxy({
        respond: () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: { id: { record_id: "4f9c2d1e" } } }),
        }),
      });
      try {
        // The connection only: the grant is written by the REAL grants
        // service below, draft and published, exactly as the dialog does.
        await cx.seed({
          appConnections: [{ provider: "attio" }],
          withApiKey: true,
        });
        // The service decides through the gateway's door for the api, so
        // this gateway opens it and the service holds the same secret.
        const gw = await cx.startGateway({
          env: {
            ...DOOR_ENV,
            HTTP_PROXY: proxy.url,
            HTTPS_PROXY: proxy.url,
            NO_PROXY: "127.0.0.1",
          },
        });
        await useApiServices(cx, gw.origin, DOOR_SECRET);
        const grants = await import("@onecli/api/services/grants-service");
        const { alwaysAllowApprovals } =
          await import("@onecli/api/services/always-allow-service");
        const scope = {
          workspaceId: cx.ids.workspace,
          organizationId: cx.ids.org,
        };
        const connectionId = `${cx.ids.workspace}-conn-0`;
        // Product default: reads allowed, every write asks.
        await grants.setConnectionGrant(
          scope,
          cx.ids.agent,
          connectionId,
          { access: "default" },
          cx.ids.user,
        );
        await fetch(`${gw.origin}/v1/cache/invalidate`, {
          method: "POST",
          headers: { authorization: `Bearer ${cx.ids.apiKey}` },
        });

        const update = (record: string) => ({
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/${record}`,
          token: cx.ids.agentToken,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
        });

        // 1. Held, and the row names the permission the click flips.
        const held = await startHeldRequest(
          gw.origin,
          update("4f9c2d1e"),
          HOLD_MS,
        );
        const row = await waitForApproval(gw, cx.ids.apiKey);
        expect(row.grantTool).toEqual({
          connectionId,
          toolId: "update_record",
        });

        // 2. The click, through the control plane's real service.
        const result = await alwaysAllowApprovals({
          ...scope,
          userId: cx.ids.user,
          userEmail: `${cx.ids.nonce}@e2e.invalid`,
          approvalIds: [row.id],
        });
        expect(result).toEqual({
          decided: [row.id],
          alreadySettled: [],
          failed: [],
        });

        // 3. The held update was released to Attio.
        expect((await held.response).status).toBe(200);

        // 4. Manage permissions shows the change.
        const grant = (
          await grants.getAgentGrants(scope, cx.ids.agent)
        ).connections.find((c) => c.connectionId === connectionId);
        expect(grant?.allow).toContain("update_record");
        expect(grant?.ask).not.toContain("update_record");

        // 5. The next update goes straight through: answered at once, never
        //    held for a card (withAudit flushed the gateway's rules before
        //    the service approved).
        const next = await throughProxy(gw.origin, {
          ...update("7a1b"),
          timeoutMs: 5_000,
        });
        expect(next.status).toBe(200);
        expect(
          proxy
            .requests()
            .filter((r) => r.method === "PATCH")
            .map((r) => r.url),
        ).toEqual([
          `${ATTIO}/objects/people/records/4f9c2d1e`,
          `${ATTIO}/objects/people/records/7a1b`,
        ]);

        // 6. Nothing else moved: a create still asks.
        const create = await startHeldRequest(
          gw.origin,
          {
            method: "POST",
            url: `${ATTIO}/objects/people/records`,
            token: cx.ids.agentToken,
            body: "{}",
          },
          HOLD_MS,
        );
        const createRow = await waitForApproval(gw, cx.ids.apiKey);
        expect(createRow.grantTool?.toolId).toBe("create_record");
        await decideApproval(gw, cx.ids.apiKey, createRow.id, "deny");
        expect((await create.response).status).toBe(403);
      } finally {
        await proxy.close();
      }
    },
  );
});
