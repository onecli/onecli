import { describe, expect } from "vitest";

import type { PermissionWrite } from "@onecli/api/services/permission-service";

import { DOOR_ENV, DOOR_SECRET, useApiServices } from "../src/api.js";
import {
  decideApproval,
  flushVaultCache,
  waitForApproval,
} from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { listOn } from "../src/session.js";

/**
 * A newly connected app's default permission, through the real binary: an
 * session on the vault's access record reads and writes through it with the
 * app's credential, with no permission PUT by anyone and nothing held.
 *
 * The app is connected by the REAL `createConnection`, which writes the
 * default with the row.
 *
 * - Every call leaves with the credential: a read, a write, and a write no
 *   tool describes.
 * - The default names every tool, so a tool a person later turns to "ask"
 *   is held with a card that names it. The whole click: the control
 *   plane's real Always allow service writes that one tool's row back to
 *   "allow", the same write then leaves with no card, and another tool the
 *   person asked for is still held.
 * - A write no tool describes falls to the service's own row, which names no
 *   tool: held once the service is set to "ask", while the named tools still
 *   pass.
 * - A person's PUT of the service to "ask" replaces every row of the default.
 * - The same calls with no default at all.
 *
 * Hermetic: the app's host is reached through a local forward proxy. That
 * proxy carries plain http only, so each connected service is set to allow its
 * credential over plain http, as a person would on the service.
 */
const ATTIO = "http://api.attio.com/v2";
const HOLD_MS = 300;
const TOKEN = "e2e-attio-default-token";
const BEARER = `Bearer ${TOKEN}`;

const flush = (cx: Cx, origin: string) =>
  flushVaultCache(origin, cx.ids.apiKey);

const attioProxy = () =>
  startForwardProxy({
    respond: () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: [] }),
    }),
  });

const proxyEnv = (url: string) => ({
  HTTP_PROXY: url,
  HTTPS_PROXY: url,
  NO_PROXY: "127.0.0.1",
});

/**
 * Attio connected through the real service, then set to allow its
 * credential over plain http by the real service for that setting. A new
 * service refuses plain http, and the local proxy carries nothing else.
 */
const connectAttio = async (cx: Cx) => {
  const { createConnection, updateConnectionLabel } =
    await import("@onecli/api/services/connection-service");
  const scope = { workspaceId: cx.ids.vault };
  const connection = await createConnection(
    scope,
    "attio",
    { access_token: TOKEN },
    { userId: cx.ids.user },
  );
  await updateConnectionLabel(scope, connection.id, { allowPlainHttp: true });
  // A new service is on no session's list until someone adds it.
  await listOn(cx.db.prisma, cx.ids.org, cx.ids.session, [
    { connection: connection.id },
  ]);
  return connection;
};

/**
 * The scenario's session on its vault's record, and Attio connected through
 * the real service. Nothing else writes a permission.
 */
const connected = async (
  cx: Cx,
  proxyUrl: string,
  options: { door?: boolean } = {},
) => {
  await cx.seed({ withApiKey: true });
  // `door`: the gateway's door for the api is open and the services hold
  // its secret, for a scenario where a service decides a held approval.
  const door = options.door === true;
  const gw = await cx.startGateway({
    env: { ...proxyEnv(proxyUrl), ...(door ? DOOR_ENV : {}) },
  });
  await useApiServices(cx, gw.origin, door ? DOOR_SECRET : undefined);
  const connection = await connectAttio(cx);
  await flush(cx, gw.origin);
  return { gw, connection };
};

/** A person's own save of the service's permissions, then the cache flush. */
const save = async (
  cx: Cx,
  origin: string,
  connectionId: string,
  write: PermissionWrite,
) => {
  const { putServicePermissions } =
    await import("@onecli/api/services/service-service");
  await putServicePermissions(
    { userId: cx.ids.user, organizationId: cx.ids.org },
    connectionId,
    write,
  );
  await flush(cx, origin);
};

/** Every Attio tool at "allow", except `asked`, which is at "ask". */
const toolsAsking = async (
  asked: readonly string[],
): Promise<PermissionWrite["tools"]> => {
  const { toolClassesOf } =
    await import("@onecli/api/services/permission-service");
  return [...toolClassesOf("attio").keys()].map((tool) => ({
    tool,
    level: asked.includes(tool) ? "ask" : "allow",
  }));
};

/** Attio's "Get record". */
const read = (cx: Cx) => ({
  url: `${ATTIO}/objects/people/records/4f9c2d1e`,
  token: cx.ids.sessionToken,
});

/** Attio's "Create record". */
const create = (cx: Cx) => ({
  method: "POST",
  url: `${ATTIO}/objects/people/records`,
  token: cx.ids.sessionToken,
  headers: { "content-type": "application/json" },
  body: "{}",
});

/** Attio's "Update record". */
const update = (cx: Cx, record: string) => ({
  method: "PATCH",
  url: `${ATTIO}/objects/people/records/${record}`,
  token: cx.ids.sessionToken,
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ data: { values: { job_title: "CTO" } } }),
});

/** A write no Attio catalog tool describes, so only the service's row matches it. */
const undescribed = (cx: Cx) => ({
  method: "POST",
  url: `${ATTIO}/objects/people/attributes`,
  token: cx.ids.sessionToken,
  headers: { "content-type": "application/json" },
  body: "{}",
});

/** Each tool's level on the connection, as the vault reads it back. */
const toolLevels = async (cx: Cx, connectionId: string) => {
  const { getServicePermissions } =
    await import("@onecli/api/services/service-service");
  const { tools } = await getServicePermissions(
    { userId: cx.ids.user, organizationId: cx.ids.org },
    connectionId,
  );
  return new Map(tools.map((t) => [t.tool, t.level]));
};

describe("a connected app's default permission (wire-level)", () => {
  scenario(
    "with no PUT, a read and a write leave with the credential and nothing is held",
    async (cx) => {
      const proxy = await attioProxy();
      try {
        const { gw, connection } = await connected(cx, proxy.url);

        // Every tool of the catalog has its own "allow" row.
        const { toolClassesOf } =
          await import("@onecli/api/services/permission-service");
        const levels = await toolLevels(cx, connection.id);
        expect([...levels.keys()].sort()).toEqual(
          [...toolClassesOf("attio").keys()].sort(),
        );
        expect(new Set(levels.values())).toEqual(new Set(["allow"]));

        // A read, a write, and a write no tool describes: each leaves at
        // once, and each carries the app's credential.
        for (const call of [read(cx), create(cx), undescribed(cx)]) {
          const res = await throughProxy(gw.origin, {
            ...call,
            timeoutMs: 5_000,
          });
          expect(res.status, call.url).toBe(200);
        }
        expect(
          proxy.requests().map((r) => [r.method, r.header("authorization")]),
        ).toEqual([
          ["GET", BEARER],
          ["POST", BEARER],
          ["POST", BEARER],
        ]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "Always allow on a tool a person turned to ask: that tool passes from then on, another asked tool is still held",
    async (cx) => {
      const proxy = await attioProxy();
      try {
        const { gw, connection } = await connected(cx, proxy.url, {
          door: true,
        });
        const { alwaysAllowApprovals } =
          await import("@onecli/api/services/always-allow-service");

        // 0. A person turns two write tools to "ask".
        await save(cx, gw.origin, connection.id, {
          service: "allow",
          tools: await toolsAsking(["create_record", "update_record"]),
        });

        // 1. An update is held, and its card names the tool.
        const held = await startHeldRequest(
          gw.origin,
          update(cx, "4f9c"),
          HOLD_MS,
        );
        const row = await waitForApproval(gw, cx.ids.apiKey);
        expect(row.alwaysAllowTool).toEqual({
          serviceId: connection.id,
          toolId: "update_record",
        });

        // 2. One click, through the control plane's real service.
        expect(
          await alwaysAllowApprovals({
            workspaceId: cx.ids.vault,
            organizationId: cx.ids.org,
            userId: cx.ids.user,
            userEmail: `${cx.ids.nonce}@e2e.invalid`,
            approvalIds: [row.id],
          }),
        ).toEqual({ decided: [row.id], alreadySettled: [], failed: [] });
        expect((await held.response).status).toBe(200);

        // 3. It wrote that tool's row, and only that: the other asked tool
        //    keeps its "ask" row, and every other tool stays at "allow".
        const after = await toolLevels(cx, connection.id);
        expect(after.get("update_record")).toBe("allow");
        expect(after.get("create_record")).toBe("ask");
        expect(
          [...after].filter(
            ([tool, level]) => tool !== "create_record" && level !== "allow",
          ),
        ).toEqual([]);
        const askRows = await cx.db.prisma.policyRuleV2.findMany({
          where: {
            workspaceId: cx.ids.vault,
            status: "draft",
            requireApproval: true,
            targets: { some: { appConnectionId: connection.id } },
          },
          select: { targets: { select: { appTools: true } } },
        });
        expect(
          askRows.flatMap((r) => r.targets.flatMap((t) => t.appTools)),
        ).toEqual(["create_record"]);

        // 4. The next update leaves at once, with the credential, no card.
        const next = await throughProxy(gw.origin, {
          ...update(cx, "7a1b"),
          timeoutMs: 5_000,
        });
        expect(next.status).toBe(200);
        expect(
          proxy
            .requests()
            .filter((r) => r.method === "PATCH")
            .map((r) => [r.url, r.header("authorization")]),
        ).toEqual([
          [`${ATTIO}/objects/people/records/4f9c`, BEARER],
          [`${ATTIO}/objects/people/records/7a1b`, BEARER],
        ]);

        // 5. The other asked tool is still held, and still names itself.
        const other = await startHeldRequest(gw.origin, create(cx), HOLD_MS);
        const otherRow = await waitForApproval(gw, cx.ids.apiKey);
        expect(otherRow.alwaysAllowTool).toEqual({
          serviceId: connection.id,
          toolId: "create_record",
        });
        await decideApproval(gw, cx.ids.apiKey, otherRow.id, "deny");
        expect((await other.response).status).toBe(403);
        expect(proxy.requests().filter((r) => r.method === "POST")).toEqual([]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "a write no tool describes falls to the service's own row: held once the service asks, and names no tool",
    async (cx) => {
      const proxy = await attioProxy();
      try {
        const { gw, connection } = await connected(cx, proxy.url);

        // The service's level to "ask", every tool still at "allow".
        await save(cx, gw.origin, connection.id, {
          service: "ask",
          tools: await toolsAsking([]),
        });

        // A described write still matches its own tool's row and leaves.
        const described = await throughProxy(gw.origin, {
          ...create(cx),
          timeoutMs: 5_000,
        });
        expect(described.status).toBe(200);

        // No tool row can hold this write. The service's row does, and that
        // row lists no tool: the card has nothing to flip and "Always
        // allow" is not offered.
        const held = await startHeldRequest(
          gw.origin,
          undescribed(cx),
          HOLD_MS,
        );
        const row = await waitForApproval(gw, cx.ids.apiKey);
        expect(row.alwaysAllowTool ?? null).toBeNull();
        await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
        expect((await held.response).status).toBe(403);
        expect(proxy.requests().map((r) => r.url)).toEqual([
          `${ATTIO}/objects/people/records`,
        ]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "setting the service to ask replaces the default's rows: a read is then held",
    async (cx) => {
      const proxy = await attioProxy();
      try {
        const { gw, connection } = await connected(cx, proxy.url);

        // A person's own PUT: the service at "ask", and no tool rows.
        await save(cx, gw.origin, connection.id, { service: "ask", tools: [] });

        // None of the default's rows is left to let anything through.
        // (Published snapshots of earlier generations stay, for rollback:
        // the draft is what the next publish carries, and the read below
        // is what the gateway does with it.)
        const rules = await cx.db.prisma.policyRuleV2.findMany({
          where: {
            workspaceId: cx.ids.vault,
            status: "draft",
            targets: { some: { appConnectionId: connection.id } },
          },
          select: {
            requireApproval: true,
            action: true,
            targets: { select: { appTools: true } },
          },
        });
        expect(rules).toEqual([
          {
            requireApproval: true,
            action: "allow",
            targets: [{ appTools: [] }],
          },
        ]);

        const held = await startHeldRequest(gw.origin, read(cx), HOLD_MS);
        const row = await waitForApproval(gw, cx.ids.apiKey);
        expect(row.alwaysAllowTool ?? null).toBeNull();
        await decideApproval(gw, cx.ids.apiKey, row.id, "deny");
        expect((await held.response).status).toBe(403);
        expect(proxy.requests()).toEqual([]);
      } finally {
        await proxy.close();
      }
    },
  );

  // The control for the first scenario: the same session and the same app
  // row, written straight to the table with no default. The calls still
  // leave, but with no credential, so it is the default that injects it.
  scenario(
    "without the default, the same calls leave with no credential",
    async (cx) => {
      const proxy = await attioProxy();
      try {
        await cx.seed({
          appConnections: [{ provider: "attio" }],
          withApiKey: true,
        });
        const gw = await cx.startGateway({ env: proxyEnv(proxy.url) });
        await useApiServices(cx, gw.origin);
        // This service allows plain http too, so it is not the transport rule
        // that keeps the credential out below.
        const service = await cx.db.prisma.appConnection.findFirstOrThrow({
          where: { workspaceId: cx.ids.vault, provider: "attio" },
          select: { allowPlainHttp: true },
        });
        expect(service.allowPlainHttp).toBe(true);
        await flush(cx, gw.origin);
        for (const call of [read(cx), create(cx)]) {
          const res = await throughProxy(gw.origin, {
            ...call,
            timeoutMs: 5_000,
          });
          expect(res.status, call.url).toBe(200);
        }
        expect(
          proxy.requests().map((r) => [r.method, r.header("authorization")]),
        ).toEqual([
          ["GET", undefined],
          ["POST", undefined],
        ]);
      } finally {
        await proxy.close();
      }
    },
  );
});
