import { describe, expect } from "vitest";

import { useApiServices } from "../src/api.js";
import { savePermissions } from "../src/permissions.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The suite's own permission rows against the API's.
 *
 * Most scenarios let a vault's sessions use a service with `permitAll`,
 * which writes the permission rule by hand (`src/fixtures.ts`), so that a
 * scenario about something else does not load the API's services. A
 * hand-written row is only worth testing against if it is the row the
 * product writes. This holds the two side by side: for a key and for a
 * connected app, the published row `permitAll` wrote and the published row
 * the API's permission service writes for "allow" are the same in every
 * field the gateway reads.
 *
 * Left out of the comparison, each for a reason: the ids and names (each
 * writer makes its own), the priority (the suite keeps its rows after every
 * rule a scenario writes), the generation and the author (the API publishes
 * a draft a person saved, the suite writes the published row), and the
 * times.
 *
 * No gateway runs here: this is about rows.
 */

/**
 * A rule as the gateway reads it, without what each writer makes its own.
 * Of the published rows only the newest generation, as the gateway reads:
 * a publish keeps the generations before it.
 */
const shapeOf = async (
  cx: Cx,
  target: { secretId: string } | { appConnectionId: string },
) => {
  const newest = await cx.db.prisma.policyRuleV2.aggregate({
    where: { workspaceId: cx.ids.vault, status: "published" },
    _max: { generation: true },
  });
  const rules = await cx.db.prisma.policyRuleV2.findMany({
    where: {
      workspaceId: cx.ids.vault,
      status: "published",
      generation: newest._max.generation ?? 0,
      source: "permission",
      targets: { some: target },
    },
    include: { targets: true, identities: true },
    orderBy: { priority: "asc" },
  });
  return rules.map((rule) => ({
    scope: rule.scope,
    organizationId: rule.organizationId,
    workspaceId: rule.workspaceId,
    status: rule.status,
    enabled: rule.enabled,
    isDefault: rule.isDefault,
    source: rule.source,
    action: rule.action,
    requireApproval: rule.requireApproval,
    rateLimit: rule.rateLimit,
    rateLimitWindow: rule.rateLimitWindow,
    conditions: rule.conditions,
    targets: rule.targets.map((target) => ({
      kind: target.kind,
      appProvider: target.appProvider,
      appTools: target.appTools,
      appConnectionScope: target.appConnectionScope,
      appConnectionId: target.appConnectionId,
      secretId: target.secretId,
      secretScope: target.secretScope,
      hostPattern: target.hostPattern,
      pathPattern: target.pathPattern,
      method: target.method,
    })),
    identities: rule.identities.map((identity) => ({
      profileId: identity.profileId,
      userId: identity.userId,
      groupId: identity.groupId,
    })),
  }));
};

describe("the suite's permission rows are the API's", () => {
  scenario(
    "permitAll writes, for a key and for a connected app, the row the API writes for allow",
    async (cx) => {
      await cx.seed({
        withApiKey: true,
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: "v" },
        ],
        appConnections: [{ provider: "resend" }],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      const connectionId = `${cx.ids.vault}-conn-0`;

      const byHand = {
        secret: await shapeOf(cx, { secretId }),
        connection: await shapeOf(cx, { appConnectionId: connectionId }),
      };
      // The control: the hand-written rows are there to be compared.
      expect(byHand.secret).toHaveLength(1);
      expect(byHand.connection).toHaveLength(1);

      // The API's service replaces what each service had on the vault.
      await cx.db.prisma.policyRuleV2.deleteMany({
        where: { workspaceId: cx.ids.vault, source: "permission" },
      });
      await useApiServices(cx);
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: secretId },
        { service: "allow", tools: [] },
      );
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "connection", id: connectionId, provider: "resend" },
        { service: "allow", tools: [] },
      );

      expect(await shapeOf(cx, { secretId })).toEqual(byHand.secret);
      expect(await shapeOf(cx, { appConnectionId: connectionId })).toEqual(
        byHand.connection,
      );
    },
  );
});
