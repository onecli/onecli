import { describe, expect } from "vitest";

import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * A rule that only selects a credential to inject (`source = "equipment"`),
 * through the real binary.
 *
 * Nothing writes such a row any more. A database from before 3.0 may
 * still hold them, on a vault's profile, so a session that lists a service
 * which only such a row selects must still get its credential.
 *
 * The row is written by hand: no service of the API writes this source.
 */
const SECRET = {
  hostPattern: "127.0.0.1",
  headerName: "x-test-key",
  value: "sk-e2e-injection-only",
} as const;

/** The row as an older database holds it: published, allow, on the vault's
 * profile, with the key as its one target. */
const leaveInjectionOnlyRule = async (cx: Cx): Promise<void> => {
  const ruleId = `${cx.ids.vault}-equipment-0`;
  await cx.db.prisma.policyRuleV2.create({
    data: {
      id: ruleId,
      scope: "workspace",
      workspaceId: cx.ids.vault,
      status: "published",
      generation: 1,
      enabled: true,
      isDefault: false,
      source: "equipment",
      priority: 1,
      name: "held since before 3.0",
      action: "allow",
      requireApproval: false,
      targets: {
        create: [
          {
            id: `${ruleId}-t0`,
            kind: "secret",
            secret: { connect: { id: `${cx.ids.vault}-sec-0` } },
          },
        ],
      },
      identities: {
        create: [
          { id: `${ruleId}-i0`, profile: { connect: { id: cx.ids.profile } } },
        ],
      },
    },
  });
};

describe("a rule that only selects a credential to inject (wire-level)", () => {
  scenario(
    "a session that lists a key only such a rule selects still gets it injected",
    async (cx) => {
      const upstream = await cx.upstream();
      // The key has no permission row. The session lists it (the default).
      await cx.seed({ secrets: [SECRET] });
      await leaveInjectionOnlyRule(cx);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET.value);
    },
  );

  scenario(
    "the same rule gives nothing to a session that does not list the key",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ secrets: [SECRET], lists: "none" });
      await leaveInjectionOnlyRule(cx);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBeUndefined();
    },
  );
});
