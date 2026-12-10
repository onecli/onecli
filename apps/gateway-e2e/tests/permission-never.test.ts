import { describe, expect } from "vitest";

import { useApiServices } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import { GATEWAY_APP_URL } from "../src/gateway.js";
import { savePermissions, type Permissions } from "../src/permissions.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * What "never" does on the wire for a connected app the session lists,
 * through the real binary, with the permissions saved by the REAL
 * permission service. Three cases, and they differ:
 *
 * 1. The whole service at never, no tool above it: the credential is
 *    WITHHELD and the call is NOT blocked. Every call goes out bare. When
 *    the app then refuses it, the answer is `permission_never`, naming the
 *    service and its own page.
 * 2. One tool at never, the service at allow: that tool is refused before
 *    it leaves (403 `blocked_by_policy`). The rest goes out with the
 *    credential.
 * 3. The service at never with one tool at allow: that tool goes out with
 *    the credential. Everything else is refused before it leaves.
 *
 * So "never" refuses a call only when the service is carried, which takes
 * at least one row that allows. The same case 1 for a key is in
 * `session-services.test.ts`.
 *
 * Hermetic: Attio's host is reached through a local forward proxy.
 */
const ATTIO = "http://api.attio.com/v2";
const CALLS = {
  /** Attio's "Get record". */
  read: { method: "GET", path: "/objects/people/records/4f9c2d1e" },
  /** Attio's "Update record". */
  update: { method: "PATCH", path: "/objects/people/records/4f9c2d1e" },
  /** A write no Attio tool describes. */
  undescribed: { method: "POST", path: "/nothing/describes/this" },
} as const;

interface Outcome {
  readonly status: number;
  readonly body: unknown;
  /** Whether the call reached Attio. */
  readonly left: boolean;
  /** Whether it carried the account's credential. */
  readonly credential: boolean;
}

/**
 * Attio in the vault with `write` as its permissions, on the session's
 * list, and the three calls sent in turn. `attioAnswers` is the status the
 * stand-in for Attio gives every call that reaches it.
 */
const withPermissions = async (
  cx: Cx,
  write: Permissions,
  attioAnswers: number,
): Promise<Record<keyof typeof CALLS, Outcome>> => {
  const proxy = await startForwardProxy({
    respond: () => ({
      status: attioAnswers,
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  });
  try {
    await cx.seed({
      withApiKey: true,
      appConnections: [{ provider: "attio" }],
    });
    const gw = await cx.startGateway({
      env: {
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1",
      },
    });
    await useApiServices(cx, gw.origin);
    await savePermissions(
      cx,
      cx.ids.vault,
      {
        table: "connection",
        id: `${cx.ids.vault}-conn-0`,
        provider: "attio",
      },
      write,
    );
    await flushVaultCache(gw.origin, cx.ids.apiKey);

    const send = async ({
      method,
      path,
    }: (typeof CALLS)[keyof typeof CALLS]): Promise<Outcome> => {
      const before = proxy.requests().length;
      const res = await throughProxy(gw.origin, {
        method,
        url: `${ATTIO}${path}`,
        token: cx.ids.sessionToken,
        headers: { "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: "{}" }),
        timeoutMs: 10_000,
      });
      const sent = proxy.requests()[before];
      return {
        status: res.status,
        body: res.json(),
        left: sent !== undefined,
        credential: sent?.header("authorization") !== undefined,
      };
    };
    return {
      read: await send(CALLS.read),
      update: await send(CALLS.update),
      undescribed: await send(CALLS.undescribed),
    };
  } finally {
    await proxy.close();
  }
};

describe("never, for a connected app the session lists (wire-level)", () => {
  scenario(
    "the whole service at never: every call goes out bare, and a refusal by the app becomes permission_never",
    async (cx) => {
      const out = await withPermissions(
        cx,
        { service: "never", tools: [] },
        401,
      );
      const connectionId = `${cx.ids.vault}-conn-0`;
      const page = `${GATEWAY_APP_URL}/v/${cx.ids.vault}?service=${connectionId}`;
      for (const [call, outcome] of Object.entries(out)) {
        // Not blocked: it reached Attio. Withheld: with no credential.
        expect([call, outcome.left, outcome.credential]).toEqual([
          call,
          true,
          false,
        ]);
        expect(outcome.status, call).toBe(401);
        expect(outcome.body, call).toEqual({
          error: "permission_never",
          message: `Attio is in this agent session, but this vault is set to never give it to agents, so the call went out without it. Only your person can change that: ${page}`,
          provider: "attio",
          service_id: connectionId,
          manage_url: page,
        });
      }
    },
  );

  scenario(
    "one tool at never under a service at allow: that tool is refused before it leaves, the rest carry the credential",
    async (cx) => {
      const out = await withPermissions(
        cx,
        {
          service: "allow",
          tools: [{ tool: "update_record", level: "never" }],
        },
        200,
      );
      expect([out.read.status, out.read.left, out.read.credential]).toEqual([
        200,
        true,
        true,
      ]);
      expect([out.update.status, out.update.left]).toEqual([403, false]);
      expect(out.update.body).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "Permission update_record",
      });
      expect([
        out.undescribed.status,
        out.undescribed.left,
        out.undescribed.credential,
      ]).toEqual([200, true, true]);
    },
  );

  scenario(
    "the service at never with one tool at allow: that tool carries the credential, everything else is refused before it leaves",
    async (cx) => {
      const out = await withPermissions(
        cx,
        {
          service: "never",
          tools: [{ tool: "get_record", level: "allow" }],
        },
        200,
      );
      expect([out.read.status, out.read.left, out.read.credential]).toEqual([
        200,
        true,
        true,
      ]);
      for (const refused of [out.update, out.undescribed]) {
        expect([refused.status, refused.left]).toEqual([403, false]);
        expect(refused.body).toMatchObject({
          error: "blocked_by_policy",
          rule_name: "Permission",
        });
      }
    },
  );
});
