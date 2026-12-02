import { describe, expect } from "vitest";

import { decideApproval, waitForApproval } from "../src/control.js";
import type { WorldSpec } from "../src/fixtures.js";
import type { GatewayHandle } from "../src/gateway.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The gateway's check for the api (`POST /internal/check`), through the real
 * binary: what the gateway says it would do with a request, next to what it
 * does with that same request.
 *
 * - For an allowed, a blocked, a held and an uncredentialed request, the
 *   check and the real request agree, on one seeded vault.
 * - A check sends nothing, counts against no rate limit, and its answer
 *   holds no stored value.
 * - Only the shared secret opens it, and an agent is found inside the
 *   organization the caller names and nowhere else.
 *
 * Hermetic: the upstream is a local stub.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);
const VALUE = "e2e-check-value-7c1d";
const HOLD_MS = 300;

const WORLD: WorldSpec = {
  withApiKey: true,
  secrets: [
    {
      hostPattern: "127.0.0.1",
      pathPattern: "/v1/*",
      headerName: "x-test-key",
      value: VALUE,
    },
  ],
  grantAll: true,
  rules: [
    {
      name: "no-admin",
      action: "block",
      targets: [{ hostPattern: "127.0.0.1", pathPattern: "/v1/admin*" }],
    },
    {
      name: "ask-first",
      action: "allow",
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1", pathPattern: "/v1/send*" }],
    },
    {
      name: "one-an-hour",
      action: "allow",
      rateLimit: 1,
      rateLimitWindow: "hour",
      targets: [{ hostPattern: "127.0.0.1", pathPattern: "/v1/scarce*" }],
    },
  ],
};

interface Answer {
  status: number;
  text: string;
  retryAfter: string | null;
  decision: unknown;
  item: unknown;
  rule: unknown;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const check = async (
  gw: GatewayHandle,
  body: unknown,
  headers: Record<string, string> = { "x-gateway-secret": INTERNAL_SECRET },
): Promise<Answer> => {
  const res = await fetch(`${gw.origin}/internal/check`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const read = (name: string): unknown =>
    isRecord(parsed) ? parsed[name] : undefined;
  return {
    status: res.status,
    text,
    retryAfter: res.headers.get("retry-after"),
    decision: read("decision"),
    item: read("item"),
    rule: read("rule"),
  };
};

const start = async (cx: Cx) => {
  const upstream = await cx.upstream();
  upstream.respond({ status: 200, body: "{}" });
  await cx.seed(WORLD);
  const gw = await cx.startGateway({
    env: { GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET },
  });
  const ask = (method: string, path: string) =>
    check(gw, {
      organizationId: cx.ids.org,
      agentId: cx.ids.agent,
      method,
      url: upstream.url(path),
    });
  const send = (method: string, path: string) =>
    throughProxy(gw.origin, {
      method,
      url: upstream.url(path),
      token: cx.ids.agentToken,
    });
  return { upstream, gw, ask, send, secretId: `${cx.ids.workspace}-sec-0` };
};

describe("the gateway's check for the api", () => {
  scenario("a check and the real request agree", async (cx) => {
    const { upstream, gw, ask, send, secretId } = await start(cx);
    const item = { id: secretId, kind: "secret" };

    // Every check first: none of them reaches the upstream.
    const allowed = await ask("GET", "/v1/models");
    const blocked = await ask("GET", "/v1/admin/keys");
    const held = await ask("POST", "/v1/send");
    const bare = await ask("GET", "/other/thing");
    expect(
      [allowed, blocked, held, bare].map((a) => [a.status, a.decision]),
    ).toEqual([
      [200, "allowed"],
      [200, "blocked"],
      [200, "needs_approval"],
      [200, "no_item"],
    ]);
    expect(allowed.item).toEqual(item);
    expect(blocked.rule).toMatchObject({ name: "no-admin" });
    expect(held.rule).toMatchObject({ name: "ask-first" });
    expect(bare.item).toBeUndefined();
    expect(upstream.requests()).toHaveLength(0);
    for (const answer of [allowed, blocked, held, bare]) {
      expect(answer.text).not.toContain(VALUE);
    }
    expect(gw.logs()).not.toContain(VALUE);

    // Allowed: the real request leaves with that item's value.
    const sent = await send("GET", "/v1/models");
    expect(sent.status).toBe(200);
    expect(upstream.requests()).toHaveLength(1);
    expect(upstream.requests()[0]?.header("x-test-key")).toBe(VALUE);

    // Blocked: the real request is refused by the rule the check named.
    const refused = await send("GET", "/v1/admin/keys");
    expect(refused.status).toBe(403);
    expect(refused.json()).toMatchObject({
      error: "blocked_by_policy",
      rule_name: "no-admin",
    });
    expect(upstream.requests()).toHaveLength(1);

    // Needs approval: the real request is held, for the same rule.
    const inFlight = await startHeldRequest(
      gw.origin,
      {
        method: "POST",
        url: upstream.url("/v1/send"),
        token: cx.ids.agentToken,
        body: "{}",
      },
      HOLD_MS,
    );
    const approval = await waitForApproval(gw, cx.ids.apiKey);
    expect(approval.url).toContain("/v1/send");
    expect(upstream.requests()).toHaveLength(1);
    await decideApproval(gw, cx.ids.apiKey, approval.id, "deny");
    await inFlight.response;

    // No item: the real request leaves with no credential.
    const plain = await send("GET", "/other/thing");
    expect(plain.status).toBe(200);
    expect(upstream.requests()).toHaveLength(2);
    expect(upstream.requests()[1]?.header("x-test-key")).toBeUndefined();
  });

  scenario("a check never spends a rule's rate limit", async (cx) => {
    const { upstream, ask, send } = await start(cx);
    for (let i = 0; i < 29; i += 1) {
      const answer = await ask("GET", "/v1/scarce");
      expect([answer.status, answer.decision]).toEqual([200, "allowed"]);
      expect(answer.text).toContain("1 times a hour");
    }
    // The one request the limit allows is still there after those checks.
    expect((await send("GET", "/v1/scarce")).status).toBe(200);
    expect((await send("GET", "/v1/scarce")).status).toBe(429);
    // And a check after the limit is spent still does not count or read it.
    expect((await ask("GET", "/v1/scarce")).decision).toBe("allowed");
    expect(upstream.requests()).toHaveLength(1);
  });

  scenario("an agent's checks have a budget of their own", async (cx) => {
    const { upstream, ask, send } = await start(cx);
    // More asks than two windows hold: one of them is refused, whenever
    // a window turns.
    let refused: Answer | undefined;
    for (let i = 0; i < 61 && !refused; i += 1) {
      const answer = await ask("GET", "/v1/scarce");
      if (answer.status === 429) refused = answer;
      else expect([answer.status, answer.decision]).toEqual([200, "allowed"]);
    }
    expect(refused?.status).toBe(429);
    expect(refused?.decision).toBeUndefined();
    expect(Number(refused?.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(refused?.retryAfter)).toBeLessThanOrEqual(60);
    // A spent budget of checks refuses no request: the rule's one request
    // an hour is still there, and so is an unlimited one.
    expect((await send("GET", "/v1/scarce")).status).toBe(200);
    expect((await send("GET", "/v1/models")).status).toBe(200);
    expect(upstream.requests()).toHaveLength(2);
  });

  scenario("the gateway does not send to a refused address", async (cx) => {
    const { gw } = await start(cx);
    const answer = await check(gw, {
      organizationId: cx.ids.org,
      agentId: cx.ids.agent,
      method: "GET",
      url: "http://10.1.2.3/v1/models",
    });
    expect([answer.status, answer.decision]).toEqual([
      200,
      "destination_refused",
    ]);
  });

  scenario("a check answers word for word, with no usage code", async (cx) => {
    const { upstream, ask, secretId } = await start(cx);
    // The id an answer names a rule by is made by the database.
    const ruleId = async (id: string): Promise<string> => {
      const row = await cx.db.prisma.policyRuleV2.findUniqueOrThrow({
        where: { id },
        select: { logicalId: true },
      });
      return row.logicalId;
    };
    const item = { id: secretId, kind: "secret" };
    // The whole body of each answer, byte for byte. This build has no
    // usage meter of its own, so no answer may gain a field or a word.
    const expected = [
      {
        decision: "allowed",
        item,
        reason:
          "The agent's rules allow this request. A rule that reads the request's body was judged without one.",
        rule: {
          id: await ruleId(`${cx.ids.workspace}-grant-s0`),
          name: "grant-sec-0",
        },
      },
      {
        decision: "needs_approval",
        item,
        reason: "A rule holds this request for a person's approval.",
        rule: {
          id: await ruleId(`${cx.ids.workspace}-rule-1`),
          name: "ask-first",
        },
      },
      {
        decision: "blocked",
        item,
        reason: 'The rule "no-admin" blocks this request.',
        rule: {
          id: await ruleId(`${cx.ids.workspace}-rule-0`),
          name: "no-admin",
        },
      },
    ];
    const answers = [
      await ask("GET", "/v1/models"),
      await ask("POST", "/v1/send"),
      await ask("GET", "/v1/admin/keys"),
    ];
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(answers.map((a) => a.text)).toEqual(
      expected.map((body) => JSON.stringify(body)),
    );
    expect(upstream.requests()).toHaveLength(0);
  });

  scenario(
    "only the shared secret opens it, inside the named organization",
    async (cx) => {
      const { upstream, gw } = await start(cx);
      const body = {
        organizationId: cx.ids.org,
        agentId: cx.ids.agent,
        method: "GET",
        url: upstream.url("/v1/models"),
      };
      const refused: Record<string, Record<string, string>> = {
        "no credential": {},
        "a wrong secret": { "x-gateway-secret": `${INTERNAL_SECRET}x` },
        "the secret as a bearer": {
          authorization: `Bearer ${INTERNAL_SECRET}`,
        },
        "a workspace key": { authorization: `Bearer ${cx.ids.apiKey}` },
        "the agent's own token": {
          authorization: `Bearer ${cx.ids.agentToken}`,
        },
      };
      for (const [who, headers] of Object.entries(refused)) {
        const res = await check(gw, body, headers);
        expect(res.status, who).toBe(401);
        expect(res.decision, who).toBeUndefined();
      }

      // The agent's id under another organization's name finds nothing.
      await cx.db.prisma.organization.create({
        data: {
          id: `${cx.ids.org}-other`,
          name: "other",
          slug: `${cx.ids.org}-other`,
        },
      });
      // An agent that does not exist answers the very same, word for word.
      const missing = await check(gw, { ...body, agentId: "no-such-agent" });
      expect(missing.status).toBe(404);
      for (const organizationId of [`${cx.ids.org}-other`, "no-such-org"]) {
        const res = await check(gw, { ...body, organizationId });
        expect([organizationId, res.status]).toEqual([organizationId, 404]);
        expect(res.decision).toBeUndefined();
        expect(res.text).toBe(missing.text);
      }
      expect((await check(gw, body)).decision).toBe("allowed");

      // A body with anything else in it is refused whole.
      for (const extra of [
        { token: cx.ids.agentToken },
        { workspaceId: "w" },
      ]) {
        expect((await check(gw, { ...body, ...extra })).status).toBe(400);
      }
      expect(
        (await check(gw, { ...body, url: "ftp://127.0.0.1/x" })).status,
      ).toBe(400);
      expect(upstream.requests()).toHaveLength(0);
      expect(gw.logs()).not.toContain(INTERNAL_SECRET);
    },
  );
});
