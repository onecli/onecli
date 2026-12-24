import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import { keepRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

const ATTIO = "http://api.attio.com/v2";

const attioWorld = (ask: string[]): WorldSpec => ({
  appConnections: [{ provider: "attio" }],
  ...chooseTools("attio", { ask, otherReads: "ask", otherWrites: "ask" }),
});

describe("always allow: what the pending row names (wire-level)", () => {
  scenario(
    "an Attio update held by the 'Update record' permission names that tool and the row",
    async (cx) => {
      await cx.seed({
        ...attioWorld(["update_record", "upsert_record"]),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const kept = await keepRequest(gw.origin, {
        method: "PATCH",
        url: `${ATTIO}/objects/people/records/4f9c2d1e`,
        token: cx.ids.sessionToken,
        body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool).toEqual({
        serviceId: `${cx.ids.vault}-conn-0`,
        toolId: "update_record",
      });
      // The tool's own permission row, as the API wrote it: its logical
      // id is stable across publishes.
      const permission = await cx.db.prisma.policyRuleV2.findFirstOrThrow({
        where: {
          workspaceId: cx.ids.vault,
          status: "published",
          name: "Permission update_record",
        },
        select: { logicalId: true },
      });
      expect(row.ruleId).toBe(permission.logicalId);

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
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

      const kept = await keepRequest(gw.origin, {
        method: "PUT",
        url: `${ATTIO}/objects/people/records?matching_attribute=email_addresses`,
        token: cx.ids.sessionToken,
        body: JSON.stringify({
          data: { values: { email_addresses: ["alex@example.com"] } },
        }),
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool?.toolId).toBe("upsert_record");

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
    },
  );

  scenario(
    "a request held by the row that names no tool names no tool",
    async (cx) => {
      // A write no Attio catalog tool describes: no tool's row matches it,
      // and the service's own row, which names no tool, holds it.
      await cx.seed({ ...attioWorld(["update_record"]), withApiKey: true });
      const gw = await cx.startGateway();

      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: `${ATTIO}/objects/people/attributes`,
        token: cx.ids.sessionToken,
        body: "{}",
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
    },
  );

  scenario(
    "a Linear GraphQL mutation names no tool, though the permission asks for one",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "linear" }],
        // Every mutation is one POST /graphql, so the strictest write tool
        // decides them all: each one asks.
        ...chooseTools("linear", {
          ask: [
            "create_issue",
            "update_issue",
            "create_comment",
            "delete_issue",
          ],
          otherReads: "ask",
          otherWrites: "ask",
        }),
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const kept = await keepRequest(gw.origin, {
        method: "POST",
        url: "http://api.linear.app/graphql",
        token: cx.ids.sessionToken,
        body: JSON.stringify({
          query: "mutation { issueCreate(input: {}) { success } }",
        }),
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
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
        permitAll: true,
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const kept = await keepRequest(gw.origin, {
        method: "PATCH",
        url: `${ATTIO}/objects/people/records/4f9c2d1e`,
        token: cx.ids.sessionToken,
        body: "{}",
      });
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.ruleId ?? null).toBeNull();
      expect(row.alwaysAllowTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await kept.collect()).status).toBe(403);
    },
  );
});
