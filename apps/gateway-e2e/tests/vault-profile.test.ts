import { describe, expect } from "vitest";

import {
  DOOR_ENV,
  DOOR_SECRET,
  putAgentOnVaultProfile,
  useApiServices,
} from "../src/api.js";
import {
  decideApproval,
  flushWorkspaceCache,
  waitForApproval,
} from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * An agent on its vault's profile, through the real binary.
 * The vault's permissions are written by the REAL `/v2` permission service
 * and the agent is put on the profile by an `access_profile_agents` row, as the
 * move will write it.
 *
 * - A secret the vault allows is injected; once the vault says never, the
 *   key is not injected and the call goes out without it. A leftover grant
 *   naming the agent itself matches nobody.
 * - A request held by a vault permission names its tool (`grantTool`), and
 *   Always allow flips the vault's rule, releases the request, and the next
 *   one needs no card.
 * - A profile row whose vault link is gone is refused at connect (407):
 *   fail closed.
 *
 * Hermetic: upstreams are local stubs or a local forward proxy.
 */
const HOLD_MS = 300;
const SECRET = "sk-e2e-profile-value";
const ATTIO = "http://api.attio.com/v2";

/** Put the scenario's agent on its vault's profile. */
const onProfile = (cx: Cx): Promise<string> =>
  putAgentOnVaultProfile(cx, cx.ids.workspace, cx.ids.agent);

const writePermission = async (
  cx: Cx,
  item:
    | { table: "secret"; id: string }
    | {
        table: "connection";
        id: string;
        provider: string;
      },
  write: {
    item: "allow" | "ask" | "never" | null;
    tools: { tool: string; level: "allow" | "ask" | "never" }[];
  },
) => {
  const perm = await import("@onecli/api/services/permission-service");
  const policy = await import("@onecli/api/services/policy-service");
  const scopeBase = {
    scope: "workspace" as const,
    workspaceId: cx.ids.workspace,
  };
  await cx.db.prisma.$transaction(async (tx) => {
    await policy.lockScope(tx, scopeBase);
    await perm.deleteItemPermissionsInTx(tx, cx.ids.workspace, item);
    await perm.writeItemPermissionsInTx(
      tx,
      cx.ids.org,
      cx.ids.workspace,
      item,
      write,
      cx.ids.user,
    );
    await policy.publishDraftInTx(tx, scopeBase, cx.ids.user);
  });
};

const flush = (cx: Cx, origin: string) =>
  flushWorkspaceCache(origin, cx.ids.apiKey);

describe("an agent on its vault's profile (wire-level)", () => {
  scenario(
    "injects what the vault allows, and never sends a key at never",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        withApiKey: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      await onProfile(cx);
      const secret = {
        table: "secret" as const,
        id: `${cx.ids.workspace}-sec-0`,
      };

      await writePermission(cx, secret, { item: "allow", tools: [] });
      await flush(cx, gw.origin);
      const allowed = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.agentToken,
      });
      expect(allowed.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);

      await writePermission(cx, secret, { item: "never", tools: [] });
      await flush(cx, gw.origin);
      // A key at never is never handed to the agent, and it governs only
      // itself: the call goes out without it rather than being refused.
      const bare = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.agentToken,
      });
      expect(bare.status).toBe(200);
      const [, second] = await upstream.waitForRequests(2);
      expect(second?.header("x-test-key")).toBeUndefined();

      // Terminating runs the final telemetry flush. Every row names the
      // agent's vault. The bare call carried no
      // credential, so only the injected request is logged.
      expect((await gw.terminate()).code).toBe(0);
      const rows = await cx.db.prisma.requestLog.findMany({
        where: { agentId: cx.ids.agent },
        orderBy: { createdAt: "asc" },
      });
      expect(rows.map((r) => [r.status, r.workspaceId])).toEqual([
        [200, cx.ids.workspace],
      ]);
    },
  );

  scenario("a leftover grant naming the agent matches nobody", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      withApiKey: true,
      secrets: [
        { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
      ],
    });
    // A grant written the 2.x way: its identity names the agent itself.
    const rule = `${cx.ids.workspace}-leftover`;
    await cx.db.prisma.policyRuleV2.create({
      data: {
        id: rule,
        scope: "workspace",
        workspaceId: cx.ids.workspace,
        status: "published",
        generation: 1,
        enabled: true,
        isDefault: false,
        source: "grant",
        priority: 1,
        name: "leftover",
        action: "allow",
        requireApproval: false,
        targets: {
          create: [
            {
              id: `${rule}-t0`,
              kind: "secret",
              secret: { connect: { id: `${cx.ids.workspace}-sec-0` } },
            },
          ],
        },
        identities: {
          create: [
            { id: `${rule}-i0`, agent: { connect: { id: cx.ids.agent } } },
          ],
        },
      },
    });
    const gw = await cx.startGateway();
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-test-key")).toBeUndefined();
  });

  scenario("a broken profile link is refused at connect", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      withApiKey: true,
      secrets: [
        { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
      ],
      grantAll: true,
    });
    const gw = await cx.startGateway();
    await useApiServices(cx, gw.origin);
    const profileId = await onProfile(cx);
    await cx.db.prisma.accessProfileVault.deleteMany({
      where: { profileId },
    });
    await flush(cx, gw.origin);
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(res.status).toBe(407);
    expect(upstream.requests()).toHaveLength(0);
  });

  scenario(
    "Always allow on a vault permission flips the vault's rule and releases the request",
    async (cx) => {
      const proxy = await startForwardProxy({
        respond: () => ({
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: { id: { record_id: "4f9c2d1e" } } }),
        }),
      });
      try {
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
        await onProfile(cx);
        const connectionId = `${cx.ids.workspace}-conn-0`;
        const scope = {
          workspaceId: cx.ids.workspace,
          organizationId: cx.ids.org,
        };
        // Through the grants service: on a profile agent it writes the
        // vault's permissions. Reads allowed, writes ask.
        const grants = await import("@onecli/api/services/grants-service");
        await grants.setConnectionGrant(
          scope,
          cx.ids.agent,
          connectionId,
          {
            access: "custom",
            allow: [],
            ask: ["update_record", "create_record"],
            otherReads: "allow",
            otherWrites: "allow",
          },
          cx.ids.user,
        );
        expect(
          await cx.db.prisma.policyRuleIdentity.count({
            where: { agentId: cx.ids.agent },
          }),
        ).toBe(0);
        await flush(cx, gw.origin);

        const update = (record: string) => ({
          method: "PATCH",
          url: `${ATTIO}/objects/people/records/${record}`,
          token: cx.ids.agentToken,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
        });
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

        const { alwaysAllowApprovals } =
          await import("@onecli/api/services/always-allow-service");
        const result = await alwaysAllowApprovals({
          ...scope,
          userId: cx.ids.user,
          userEmail: `${cx.ids.nonce}@e2e.invalid`,
          approvalIds: [row.id],
        });
        expect(result.decided).toEqual([row.id]);
        expect((await held.response).status).toBe(200);

        const grant = (
          await grants.getAgentGrants(scope, cx.ids.agent)
        ).connections.find((c) => c.connectionId === connectionId);
        expect(grant?.allow).toContain("update_record");
        expect(grant?.ask).toEqual(["create_record"]);

        const next = await throughProxy(gw.origin, {
          ...update("7a1b"),
          timeoutMs: 5_000,
        });
        expect(next.status).toBe(200);

        // Nothing else moved: a create still asks.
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
