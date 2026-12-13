import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * "Always allow" end to end through the real binary: what the pending row
 * names, since every card surface (web, Slack, the API's write path) offers
 * Always allow only when the row names an `alwaysAllowTool` to flip.
 *
 * - An Attio update held by a permission that asks for "Update record"
 *   names that tool, on the connection that won injection, and the
 *   permission row's logical id as `ruleId`.
 * - Attio's assert (`PUT .../records?matching_attribute=`) names its own
 *   "Create or update record" tool, never "Update record": it can create.
 * - A request held by the service's own row, which names no tool, names
 *   none.
 * - A Linear GraphQL mutation (every operation is `POST /graphql`) names none,
 *   so a click can never flip an operation the card did not show.
 * - An ORGANIZATION rule that holds names neither a tool nor its id: every
 *   member of the vault reads the row.
 *
 * The whole click (the API's Always allow service flips the tool, the held
 * request is released, the next one needs no card) is in
 * `app-default.test.ts`, on the permissions a newly connected app gets.
 *
 * Hermetic: a held request is DENIED, so nothing egresses.
 */
const HOLD_MS = 300;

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

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/4f9c2d1e`,
          token: cx.ids.sessionToken,
          body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
        },
        HOLD_MS,
      );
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
          token: cx.ids.sessionToken,
          body: JSON.stringify({
            data: { values: { email_addresses: ["alex@example.com"] } },
          }),
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool?.toolId).toBe("upsert_record");

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "a request held by the row that names no tool names no tool",
    async (cx) => {
      // A write no Attio catalog tool describes: no tool's row matches it,
      // and the service's own row, which names no tool, holds it.
      await cx.seed({ ...attioWorld(["update_record"]), withApiKey: true });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "POST",
          url: `${ATTIO}/objects/people/attributes`,
          token: cx.ids.sessionToken,
          body: "{}",
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );

  scenario(
    "a Linear GraphQL mutation names no tool, though the permission asks for one",
    async (cx) => {
      await cx.seed({
        appConnections: [{ provider: "linear" }],
        ...chooseTools("linear", {
          ask: ["create_issue", "delete_issue"],
          otherReads: "ask",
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
          token: cx.ids.sessionToken,
          body: JSON.stringify({
            query: "mutation { issueCreate(input: {}) { success } }",
          }),
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.alwaysAllowTool ?? null).toBeNull();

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
        permitAll: true,
        withApiKey: true,
      });
      const gw = await cx.startGateway();

      const held = await startHeldRequest(
        gw.origin,
        {
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/4f9c2d1e`,
          token: cx.ids.sessionToken,
          body: "{}",
        },
        HOLD_MS,
      );
      const row = await waitForApproval(gw, cx.ids.apiKey);
      expect(row.ruleId ?? null).toBeNull();
      expect(row.alwaysAllowTool ?? null).toBeNull();

      await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
      expect((await held.response).status).toBe(403);
    },
  );
});
