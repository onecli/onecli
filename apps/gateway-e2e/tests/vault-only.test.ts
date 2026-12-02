import { describe, expect } from "vitest";

import { agentOnNewVault } from "../src/agent-credential.js";
import { putAgentOnVaultProfile, useApiServices } from "../src/api.js";
import { flushWorkspaceCache } from "../src/control.js";
import { oldKey } from "../src/credentials.js";
import { addSecret } from "../src/fixtures.js";
import { seedOldKey } from "../src/old-key.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * Never outside the vault, through the real binary. Two
 * vaults in one organization, each with an agent on its vault's profile:
 *
 * - each agent is handed its own vault's secret and nothing else, not the
 *   other vault's and not the organization's, though a published rule
 *   names both for it;
 * - a key moved to the other vault (`moveItem`, then the two flushes the
 *   `/v2` route makes) is handed by its new vault's agent at once, and its
 *   old vault's agent no longer gets it, with no wait on a cache TTL.
 *
 * Hermetic: the upstream is a local stub.
 */
const A_VALUE = "sk-e2e-vault-a";
const B_VALUE = "sk-e2e-vault-b";
const ORG_VALUE = "sk-e2e-vault-org";

/** Allow an item on its vault (the real `/v2` permission write). */
const allow = async (cx: Cx, vaultId: string, secretId: string) => {
  const perm = await import("@onecli/api/services/permission-service");
  const policy = await import("@onecli/api/services/policy-service");
  const scopeBase = { scope: "workspace" as const, workspaceId: vaultId };
  const item = { table: "secret" as const, id: secretId };
  await cx.db.prisma.$transaction(async (tx) => {
    await policy.lockScope(tx, scopeBase);
    await perm.deleteItemPermissionsInTx(tx, vaultId, item);
    await perm.writeItemPermissionsInTx(
      tx,
      cx.ids.org,
      vaultId,
      item,
      { item: "allow", tools: [] },
      cx.ids.user,
    );
    await policy.publishDraftInTx(tx, scopeBase, cx.ids.user);
  });
};

/** A second vault in the scenario's organization, with its own agent and
 * key. Its secret uses its own header so a leak is visible by name. */
const secondVault = async (cx: Cx) => {
  const { vault, agent, token } = await agentOnNewVault(cx, "b");
  const apiKey = oldKey("oc_");
  await seedOldKey(cx.db.prisma, {
    id: `${vault}-key`,
    key: apiKey,
    userId: cx.ids.user,
    organizationId: cx.ids.org,
    workspaceId: vault,
  });
  await addSecret(
    cx.db.prisma,
    { ...cx.ids, workspace: vault },
    { hostPattern: "127.0.0.1", headerName: "x-key-b", value: B_VALUE },
    `${vault}-sec-0`,
  );
  return { vault, agent, token, apiKey, secret: `${vault}-sec-0` };
};

const headers = async (
  cx: Cx,
  origin: string,
  url: string,
  token: string,
  upstream: Awaited<ReturnType<Cx["upstream"]>>,
) => {
  const before = upstream.requests().length;
  const res = await throughProxy(origin, { url, token });
  expect(res.status).toBe(200);
  const seen = (await upstream.waitForRequests(before + 1))[before];
  return {
    a: seen?.header("x-key-a"),
    b: seen?.header("x-key-b"),
    org: seen?.header("x-key-org"),
  };
};

describe("never outside the vault (wire-level)", () => {
  scenario(
    "each agent is handed its own vault's secret, never another's or the organization's",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        withApiKey: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-key-a", value: A_VALUE },
          {
            hostPattern: "127.0.0.1",
            headerName: "x-key-org",
            value: ORG_VALUE,
            scope: "organization",
          },
        ],
      });
      const b = await secondVault(cx);
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      await putAgentOnVaultProfile(cx, cx.ids.workspace, cx.ids.agent);
      await putAgentOnVaultProfile(cx, b.vault, b.agent);
      const aSecret = `${cx.ids.workspace}-sec-0`;
      const orgSecret = `${cx.ids.workspace}-sec-1`;
      await allow(cx, cx.ids.workspace, aSecret);
      await allow(cx, b.vault, b.secret);

      // A published organization rule names, for both profiles, the
      // organization secret and each vault's secret: a rule never widens
      // the pool.
      const profiles = await cx.db.prisma.accessProfileVault.findMany({
        where: { vaultId: { in: [cx.ids.workspace, b.vault] } },
      });
      await cx.db.prisma.policyRuleV2.create({
        data: {
          scope: "organization",
          organizationId: cx.ids.org,
          status: "published",
          generation: 1,
          priority: 1,
          source: "custom",
          name: "names everything for everyone",
          action: "allow",
          identities: {
            create: profiles.map((p) => ({ profileId: p.profileId })),
          },
          targets: {
            create: [orgSecret, aSecret, b.secret].map((secretId) => ({
              kind: "secret",
              secretId,
            })),
          },
        },
      });
      await flushWorkspaceCache(gw.origin, cx.ids.apiKey);
      await flushWorkspaceCache(gw.origin, b.apiKey);

      const url = upstream.url("/v1/models");
      expect(
        await headers(cx, gw.origin, url, cx.ids.agentToken, upstream),
      ).toEqual({ a: A_VALUE, b: undefined, org: undefined });
      expect(await headers(cx, gw.origin, url, b.token, upstream)).toEqual({
        a: undefined,
        b: B_VALUE,
        org: undefined,
      });
    },
  );

  scenario(
    "a moved key follows its vault at once, through the move's flushes",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        withApiKey: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-key-a", value: A_VALUE },
        ],
      });
      const b = await secondVault(cx);
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      await putAgentOnVaultProfile(cx, cx.ids.workspace, cx.ids.agent);
      await putAgentOnVaultProfile(cx, b.vault, b.agent);
      const aSecret = `${cx.ids.workspace}-sec-0`;
      await allow(cx, cx.ids.workspace, aSecret);
      await allow(cx, b.vault, b.secret);
      await flushWorkspaceCache(gw.origin, cx.ids.apiKey);
      await flushWorkspaceCache(gw.origin, b.apiKey);

      const url = upstream.url("/v1/models");
      // Warm both agents' caches before the move.
      expect(
        (await headers(cx, gw.origin, url, cx.ids.agentToken, upstream)).a,
      ).toBe(A_VALUE);
      expect((await headers(cx, gw.origin, url, b.token, upstream)).a).toBe(
        undefined,
      );

      const { moveItem } = await import("@onecli/api/services/item-service");
      const moved = await moveItem(
        {
          // The owner, at the organization: a vault-pinned caller cannot
          // reach the other vault.
          userId: cx.ids.user,
          organizationId: cx.ids.org,
          scope: "organization",
        },
        aSecret,
        b.vault,
      );
      expect(moved.fromVaultId).toBe(cx.ids.workspace);
      // The two flushes the `/v2` route makes: the new vault, then the old.
      await flushWorkspaceCache(gw.origin, b.apiKey);
      await flushWorkspaceCache(gw.origin, cx.ids.apiKey);

      // The move writes the key's default on its new vault. Allow it there,
      // as the vault's owner would.
      await allow(cx, b.vault, aSecret);
      await flushWorkspaceCache(gw.origin, b.apiKey);

      expect(
        (await headers(cx, gw.origin, url, cx.ids.agentToken, upstream)).a,
      ).toBe(undefined);
      expect((await headers(cx, gw.origin, url, b.token, upstream)).a).toBe(
        A_VALUE,
      );
    },
  );

  scenario(
    "the public build reads no link: an organization secret linked to the vault stays out",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        withApiKey: true,
        secrets: [
          {
            hostPattern: "127.0.0.1",
            headerName: "x-key-org",
            value: ORG_VALUE,
            scope: "organization",
          },
        ],
      });
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      await putAgentOnVaultProfile(cx, cx.ids.workspace, cx.ids.agent);
      const orgSecret = `${cx.ids.workspace}-sec-0`;
      await cx.db.prisma.itemVaultLink.createMany({
        data: [
          {
            id: `${cx.ids.nonce}-l-a`,
            organizationId: cx.ids.org,
            secretId: orgSecret,
            vaultId: cx.ids.workspace,
          },
        ],
      });
      const { profileId } =
        await cx.db.prisma.accessProfileVault.findFirstOrThrow({
          where: { vaultId: cx.ids.workspace },
        });
      await cx.db.prisma.policyRuleV2.create({
        data: {
          scope: "organization",
          organizationId: cx.ids.org,
          status: "published",
          generation: 1,
          priority: 1,
          source: "custom",
          name: "names the linked organization secret",
          action: "allow",
          identities: { create: [{ profileId }] },
          targets: { create: [{ kind: "secret", secretId: orgSecret }] },
        },
      });
      await flushWorkspaceCache(gw.origin, cx.ids.apiKey);
      const url = upstream.url("/v1/models");
      expect(
        (await headers(cx, gw.origin, url, cx.ids.agentToken, upstream)).org,
      ).toBe(undefined);
    },
  );
});
