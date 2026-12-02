import { describe, expect } from "vitest";

import { agentOnNewVault } from "../src/agent-credential.js";
import { putAgentOnVaultProfile, useApiServices } from "../src/api.js";
import { flushWorkspaceCache } from "../src/control.js";
import { oldKey } from "../src/credentials.js";
import { seedOldKey } from "../src/old-key.js";
import { throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * An organization rule for chosen vaults (`/v2/org/rules`, a vault
 * identity), through the real binary. The rule is written by the REAL
 * service with the profile `/v2` resolves for the vault, as the route
 * writes it.
 *
 * - A Never rule naming vault A refuses A's agent and leaves B's agent of
 *   the same organization alone.
 * - Switched to every vault (no identity), it refuses both.
 *
 * Hermetic: the upstream is a local stub.
 */

describe("an organization rule for chosen vaults (wire-level)", () => {
  scenario(
    "refuses the chosen vault's agents and leaves another vault's alone",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ withApiKey: true });
      // Vault B and its agent, in the same organization.
      const {
        vault: vaultB,
        agent: agentB,
        token: tokenB,
      } = await agentOnNewVault(cx, "b");
      const gw = await cx.startGateway();
      // A key for vault B, so B's cache can be flushed too: a flush covers
      // the key's own vault.
      const keyB = oldKey("oc_");
      await seedOldKey(cx.db.prisma, {
        id: `${vaultB}-key`,
        key: keyB,
        userId: cx.ids.user,
        organizationId: cx.ids.org,
        workspaceId: vaultB,
      });
      await useApiServices(cx);
      await putAgentOnVaultProfile(cx, cx.ids.workspace, cx.ids.agent);
      await putAgentOnVaultProfile(cx, vaultB, agentB);

      // As `/v2` writes it: the vault id resolved to its profile, in the org.
      const { profileIdsOfVaults } =
        await import("@onecli/api/services/rule-vault-identities");
      const policy = await import("@onecli/api/services/policy-service");
      const scope = { organizationId: cx.ids.org };
      const rule = await policy.createPolicyRule(
        scope,
        {
          name: "not from A",
          action: "block",
          targets: [{ kind: "network", hostPattern: "127.0.0.1" }],
        },
        cx.ids.user,
        undefined,
        {
          profileIds: await profileIdsOfVaults(cx.ids.org, cx.ids.user, [
            cx.ids.workspace,
          ]),
        },
      );
      await flushWorkspaceCache(gw.origin, cx.ids.apiKey);
      await flushWorkspaceCache(gw.origin, keyB);

      const fromA = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.agentToken,
      });
      const fromB = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: tokenB,
      });
      expect(fromA.status).toBe(403);
      expect(fromA.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "not from A",
      });
      expect(fromB.status).toBe(200);
      expect(upstream.requests()).toHaveLength(1);

      // Every vault: no identity, so both are refused.
      await policy.updatePolicyRule(
        scope,
        rule.id,
        { identities: [] },
        cx.ids.user,
        undefined,
        { profileIds: [] },
      );
      await flushWorkspaceCache(gw.origin, keyB);
      const againB = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: tokenB,
      });
      expect(againB.status).toBe(403);
      expect(againB.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "not from A",
      });
      expect(upstream.requests()).toHaveLength(1);
    },
  );
});
