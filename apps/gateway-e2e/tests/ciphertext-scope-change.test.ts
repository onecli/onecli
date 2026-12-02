import { describe, expect } from "vitest";

import { startForwardProxy } from "../src/forward-proxy.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * A stored value survives a change of its row's scope, at the gateway.
 *
 * A value is sealed for its key id, organization, table, row and column,
 * and not for its scope. So a secret or an app connection whose row goes
 * from the organization scope to the workspace scope (same row id, same
 * organization) is still injected, with no reseal.
 *
 * The values are sealed by the API's own encryptor (`src/fixtures.ts`), the
 * scope is changed with SQL, and the real gateway binary is asked to use
 * them. The API side of the same claim, on both key backends, is in
 * `packages/api/src/testing/ciphertext-scope-change-suite.ts`.
 */

const SECRET = "sk-e2e-scope-change-secret";
const TOKEN = "e2e-scope-change-pagerduty-key";
const HEADER = "x-scope-change-key";

type Scope = "workspace" | "organization";

/**
 * The three columns that make a row a workspace row or an organization row,
 * as the API's `scopeCreate` writes them: a workspace row has no
 * organization id of its own.
 */
const shapeOf = (cx: Cx, scope: Scope) =>
  scope === "organization"
    ? { scope, workspaceId: null, organizationId: cx.ids.org }
    : { scope, workspaceId: cx.ids.workspace, organizationId: null };

const secretId = (cx: Cx) => `${cx.ids.workspace}-sec-0`;
const connectionId = (cx: Cx) => `${cx.ids.workspace}-conn-0`;

const shapes = async (cx: Cx) => {
  const pick = (r: {
    scope: string;
    workspaceId: string | null;
    organizationId: string | null;
  }) => ({
    scope: r.scope,
    workspaceId: r.workspaceId,
    organizationId: r.organizationId,
  });
  return {
    secret: pick(
      await cx.db.prisma.secret.findUniqueOrThrow({
        where: { id: secretId(cx) },
      }),
    ),
    connection: pick(
      await cx.db.prisma.appConnection.findUniqueOrThrow({
        where: { id: connectionId(cx) },
      }),
    ),
  };
};

const stored = async (cx: Cx) => ({
  secret: (
    await cx.db.prisma.secret.findUniqueOrThrow({ where: { id: secretId(cx) } })
  ).encryptedValue,
  connection: (
    await cx.db.prisma.appConnection.findUniqueOrThrow({
      where: { id: connectionId(cx) },
    })
  ).credentials,
});

/**
 * Give both rows a scope, in SQL, keeping the row id and the organization.
 * All three columns are written: the scope, the workspace pointer and the
 * organization pointer.
 */
const setScope = async (cx: Cx, to: Scope) => {
  const workspace = to === "workspace" ? cx.ids.workspace : null;
  const organization = to === "organization" ? cx.ids.org : null;
  const a = await cx.db.prisma.$executeRaw`
    UPDATE secrets
    SET scope = ${to}, vault_id = ${workspace}, organization_id = ${organization}
    WHERE id = ${secretId(cx)}`;
  const b = await cx.db.prisma.$executeRaw`
    UPDATE app_connections
    SET scope = ${to}, vault_id = ${workspace}, organization_id = ${organization}
    WHERE id = ${connectionId(cx)}`;
  expect([a, b]).toEqual([1, 1]);
};

/**
 * Seed one secret and one app connection at `from`, optionally move both to
 * the other scope, then send one request for each through the gateway and
 * return what left it.
 */
const whatIsInjected = async (cx: Cx, from: Scope, to: Scope | null) => {
  const upstream = await cx.upstream();
  await cx.seed({
    grantAll: true,
    secrets: [
      {
        scope: from,
        hostPattern: "127.0.0.1",
        headerName: HEADER,
        value: SECRET,
      },
    ],
    appConnections: [
      {
        scope: from,
        provider: "pagerduty",
        label: "pagerduty-scope-change",
        credentials: { access_token: TOKEN, region: "us" },
      },
    ],
  });
  // The suite's fixtures give a workspace row its organization id as well,
  // which the API never does. Put the rows in the API's own shape first, so
  // the change below starts from a row as production holds it.
  await setScope(cx, from);
  expect(await shapes(cx)).toEqual({
    secret: shapeOf(cx, from),
    connection: shapeOf(cx, from),
  });
  const sealed = await stored(cx);
  expect(sealed.secret).toMatch(/^v2\./);
  expect(sealed.connection).toMatch(/^v2\./);

  if (to) {
    await setScope(cx, to);
    expect(await shapes(cx)).toEqual({
      secret: shapeOf(cx, to),
      connection: shapeOf(cx, to),
    });
    // Not resealed: the stored strings are the ones written at the start.
    expect(await stored(cx)).toEqual(sealed);
  }

  const proxy = await startForwardProxy();
  try {
    const gw = await cx.startGateway({
      env: {
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1",
      },
    });
    const secretRes = await throughProxy(gw.origin, {
      url: upstream.url("/scope-change"),
      token: cx.ids.agentToken,
    });
    const connectionRes = await throughProxy(gw.origin, {
      url: "http://api.pagerduty.com/incidents",
      token: cx.ids.agentToken,
      timeoutMs: 30_000,
    });
    const [seen] = await upstream.waitForRequests(1);
    return {
      seen: {
        secretStatus: secretRes.status,
        connectionStatus: connectionRes.status,
        secretHeader: seen?.header(HEADER),
        connectionHeader: proxy.requests()[0]?.header("authorization"),
      },
      logs: gw.logs(),
    };
  } finally {
    await proxy.close();
  }
};

const INJECTED = {
  secretStatus: 200,
  connectionStatus: 200,
  secretHeader: SECRET,
  connectionHeader: `Token token=${TOKEN}`,
};

describe("a stored value survives a scope change", () => {
  // Only the change into the workspace scope is shown at the gateway: an
  // organization row reaches an agent only when it is shared with the
  // agent's vault, which this public build cannot do.
  scenario(
    "organization rows that become workspace rows are still injected",
    async (cx) => {
      const { logs, seen } = await whatIsInjected(
        cx,
        "organization",
        "workspace",
      );
      expect(seen).toEqual(INJECTED);
      expect(logs).not.toContain(SECRET);
      expect(logs).not.toContain(TOKEN);
    },
  );

  // The baseline: the same world with no scope change. If it failed, the
  // case above would be saying nothing about the change.
  scenario("baseline: workspace rows, not moved, are injected", async (cx) => {
    const { seen } = await whatIsInjected(cx, "workspace", null);
    expect(seen).toEqual(INJECTED);
  });
});
