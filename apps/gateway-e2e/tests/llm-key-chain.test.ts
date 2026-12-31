import { describe, expect } from "vitest";

import { DOOR_ENV, DOOR_SECRET, useApiServices } from "../src/api.js";
import {
  decideApproval,
  flushVaultCache,
  waitForApproval,
} from "../src/control.js";
import { allowSecret, savePermissions } from "../src/permissions.js";
import { throughMitm } from "../src/mitm.js";
import {
  answerByKey,
  credentials,
  idOf,
  modelCall,
  revoked,
  seedKeys,
  send,
  windowUsedUp,
} from "../src/llm-keys.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import type { StubResponse } from "../src/upstream.js";

/**
 * The chain of a session's Anthropic keys. A request that names no key gets
 * the first one in order that is not resting: a saved place first, then
 * subscriptions before API keys, then the vault's own before a shared one,
 * then id. When the key's answer says the key is the problem (a used up
 * window, a rate limit, a revoked token, no credit, no permission), the
 * gateway sends the same request again with the next key, and the agent
 * sees only the last answer. Some refusals rest the key, so the next
 * requests start past it.
 */

const SUB_A = "sk-ant-oat01-e2e-chain-a";
const SUB_B = "sk-ant-oat01-e2e-chain-b";
const API = "sk-ant-api03-e2e-chain-key";

/** A ciphertext in the stored 3-part shape that no key decrypts. */
const CORRUPT = "AAAA:BBBB:CCCC";

/** Saves a place for a key in the vault's order. */
const place = (cx: Cx, index: number, position: number) =>
  cx.db.prisma.vaultLlmKeyOrder.create({
    data: {
      organizationId: cx.ids.org,
      vaultId: cx.ids.vault,
      secretId: idOf(cx, index),
      position,
    },
  });

/** What a subscription answers a request that is not Claude Code's. */
const notClaudeCode: StubResponse = {
  status: 429,
  body: '{"type":"error","error":{"type":"rate_limit_error","message":"Error"}}',
};

const noCredit: StubResponse = {
  status: 400,
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
};

const noPermission: StubResponse = {
  status: 403,
  body: '{"type":"error","error":{"type":"permission_error","message":"not allowed"}}',
};

/** The calls an unclaimed account sends in an hour (`unclaimed.rs`). */
const UNCLAIMED_CALLS_PER_HOUR = 120;

describe("the Claude key chain", () => {
  scenario(
    "with no saved order, a subscription goes on before the API key, in its own shape",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedKeys(cx, [
        { value: API, plan: "api_key" },
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();

      const res = await send(gw.origin, cx, upstream.url("/v1/messages"));

      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("authorization")).toBe(`Bearer ${SUB_A}`);
      expect(seen?.header("anthropic-beta")).toContain("oauth-2025-04-20");
      expect(seen?.header("x-api-key")).toBeUndefined();
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario("a saved place comes before the default rule", async (cx) => {
    const upstream = await cx.upstream();
    await seedKeys(cx, [
      { value: SUB_A, plan: "subscription" },
      { value: API, plan: "api_key" },
    ]);
    await place(cx, 1, 0);
    const gw = await cx.startGateway();

    const res = await send(gw.origin, cx, upstream.url("/v1/messages"));

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-api-key")).toBe(API);
    expect(seen?.header("authorization")).toBeUndefined();
  });

  scenario(
    "a used up window moves on to the next key and rests the first",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: windowUsedUp(3600) });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      const first = await send(gw.origin, cx, url);
      expect(first.status).toBe(200);
      expect(first.json()).toEqual({ ok: true });
      // The same body went with each key.
      const [triedA, servedB] = await upstream.waitForRequests(2);
      expect(triedA?.body).toBe(servedB?.body);
      // No header of the first key went with the second.
      expect(servedB?.header("authorization")).toBe(`Bearer ${SUB_B}`);
      expect(servedB?.header("x-api-key")).toBeUndefined();

      // A rests: the next request starts at B.
      const second = await send(gw.origin, cx, url);
      expect(second.status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_B]);
    },
  );

  scenario(
    "a subscription refusing a request that is not Claude Code's moves on and rests nothing",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: notClaudeCode });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: API, plan: "api_key" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      for (let i = 0; i < 2; i += 1) {
        const res = await send(gw.origin, cx, url);
        expect(res.status).toBe(200);
      }
      // Each request starts at A again: the refusal was this request's.
      expect(credentials(upstream)).toEqual([SUB_A, API, SUB_A, API]);
      const sentKey = upstream.requests()[1];
      expect(sentKey?.header("x-api-key")).toBe(API);
      expect(sentKey?.header("authorization")).toBeUndefined();
    },
  );

  scenario("a rate limited API key moves on and rests", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, {
      [API]: {
        status: 429,
        headers: { "retry-after": "120" },
        body: '{"type":"error","error":{"type":"rate_limit_error","message":"rpm"}}',
      },
    });
    await seedKeys(cx, [
      { value: API, plan: "api_key" },
      { value: SUB_A, plan: "subscription" },
    ]);
    await place(cx, 0, 0);
    await place(cx, 1, 1);
    const gw = await cx.startGateway();
    const url = upstream.url("/v1/messages");

    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect(credentials(upstream)).toEqual([API, SUB_A, SUB_A]);
  });

  scenario("a revoked token moves on and rests", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, { [SUB_A]: revoked });
    await seedKeys(cx, [
      { value: SUB_A, plan: "subscription" },
      { value: SUB_B, plan: "subscription" },
    ]);
    const gw = await cx.startGateway();
    const url = upstream.url("/v1/messages");

    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_B]);
  });

  scenario("a paid key with no credit moves on and rests", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, { [API]: noCredit });
    await seedKeys(cx, [
      { value: API, plan: "api_key" },
      { value: SUB_A, plan: "subscription" },
    ]);
    await place(cx, 0, 0);
    await place(cx, 1, 1);
    const gw = await cx.startGateway();
    const url = upstream.url("/v1/messages");

    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect((await send(gw.origin, cx, url)).status).toBe(200);
    expect(credentials(upstream)).toEqual([API, SUB_A, SUB_A]);
  });

  scenario(
    "a key without permission moves on and rests nothing",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: noPermission });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_A, SUB_B]);
    },
  );

  scenario(
    "a refusal of anything but a model call goes back to the agent and rests nothing",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [API]: revoked });
      await seedKeys(cx, [
        { value: API, plan: "api_key" },
        { value: SUB_A, plan: "subscription" },
      ]);
      await place(cx, 0, 0);
      await place(cx, 1, 1);
      const gw = await cx.startGateway();

      // A sign-in's profile, asked with the API key: 401, and it stands.
      const profile = await throughProxy(gw.origin, {
        url: upstream.url("/api/oauth/profile"),
        token: cx.ids.sessionToken,
        headers: { "x-api-key": "placeholder" },
      });
      expect(profile.status).toBe(401);
      expect(credentials(upstream)).toEqual([API]);

      // The API key does not rest: the next model call starts at it.
      expect(
        (await send(gw.origin, cx, upstream.url("/v1/messages"))).status,
      ).toBe(200);
      expect(credentials(upstream)).toEqual([API, API, SUB_A]);
    },
  );

  scenario(
    "an answer that is not the key's fault goes back to the agent, in one call",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      const answers: StubResponse[] = [
        {
          status: 529,
          body: '{"type":"error","error":{"type":"overloaded_error"}}',
        },
        { status: 500, body: '{"type":"error","error":{"type":"api_error"}}' },
        {
          status: 400,
          body: '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}',
        },
        {
          status: 404,
          body: '{"type":"error","error":{"type":"not_found_error"}}',
        },
      ];
      for (const answer of answers) {
        upstream.respond(answer);
        const res = await send(gw.origin, cx, url);
        expect(res.status).toBe(answer.status);
      }
      expect(credentials(upstream)).toEqual([SUB_A, SUB_A, SUB_A, SUB_A]);
    },
  );

  scenario(
    "when every key rests, the one that wakes first goes on",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, {
        [SUB_A]: windowUsedUp(7200),
        [SUB_B]: windowUsedUp(600),
      });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      // Both refuse: the agent gets the last answer.
      const first = await send(gw.origin, cx, url);
      expect(first.status).toBe(429);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B]);

      // Both rest. B wakes first, so it goes on, alone.
      const second = await send(gw.origin, cx, url);
      expect(second.status).toBe(429);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_B]);
    },
  );

  scenario(
    "a next key at ask stops the chain: the agent gets the refusal, and its retry waits for a person on that key",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: notClaudeCode });
      await seedKeys(
        cx,
        [
          { value: SUB_A, plan: "subscription" },
          { value: API, plan: "api_key" },
        ],
        { permitAll: false },
      );
      const gw = await cx.startGateway();
      await useApiServices(cx, gw.origin);
      await allowSecret(cx, cx.ids.vault, idOf(cx, 0));
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: idOf(cx, 1) },
        { service: "ask", tools: [] },
      );
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      const url = upstream.url("/v1/messages");

      const res = await send(gw.origin, cx, url);

      expect(res.status).toBe(429);
      expect(res.json()).toMatchObject({ error: { type: "rate_limit_error" } });
      expect(credentials(upstream)).toEqual([SUB_A]);

      // The refusal rested nothing, yet the retry does not meet it again:
      // this session starts at the key that asks, and waits for a person.
      const held = await startHeldRequest(gw.origin, modelCall(cx, url), 500);
      const approval = await waitForApproval(gw, cx.ids.apiKey);
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");
      expect((await held.response).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, API]);
    },
  );

  scenario(
    "a next key taken away while the first answered is not moved to",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, {
        [SUB_A]: { ...windowUsedUp(3600), delayMs: 1_500 },
      });
      await seedKeys(
        cx,
        [
          { value: SUB_A, plan: "subscription" },
          { value: SUB_B, plan: "subscription" },
        ],
        { permitAll: false },
      );
      const gw = await cx.startGateway();
      await allowSecret(cx, cx.ids.vault, idOf(cx, 0));
      await allowSecret(cx, cx.ids.vault, idOf(cx, 1));
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      const pending = send(gw.origin, cx, upstream.url("/v1/messages"));
      await upstream.waitForRequests(1);
      // A person sets B to never while A is still answering.
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: idOf(cx, 1) },
        { service: "never", tools: [] },
      );
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      const res = await pending;
      expect(res.status).toBe(429);
      expect(credentials(upstream)).toEqual([SUB_A]);
    },
  );

  scenario(
    "over plain http, a next key not allowed over it is not moved to",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: windowUsedUp(3600) });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription", allowPlainHttp: false },
      ]);
      const gw = await cx.startGateway();

      const res = await send(gw.origin, cx, upstream.url("/v1/messages"));

      expect(res.status).toBe(429);
      expect(credentials(upstream)).toEqual([SUB_A]);
    },
  );

  scenario(
    "a key refused with no key left to move to still rests",
    async (cx) => {
      const upstream = await cx.upstream();
      const rateLimited: StubResponse = {
        status: 429,
        headers: { "retry-after": "120" },
        body: '{"type":"error","error":{"type":"rate_limit_error","message":"rpm"}}',
      };
      answerByKey(upstream, { [SUB_A]: rateLimited });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      // A rests two minutes; B serves.
      expect((await send(gw.origin, cx, url)).status).toBe(200);
      // B is revoked now. A rests, so B has nowhere to move: it still rests,
      // five minutes.
      answerByKey(upstream, { [SUB_A]: rateLimited, [SUB_B]: revoked });
      expect((await send(gw.origin, cx, url)).status).toBe(401);
      // Both rest: A wakes first, so it goes on.
      expect((await send(gw.origin, cx, url)).status).toBe(429);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_B, SUB_A]);
    },
  );

  scenario(
    "a rule over every key that let the request by does not stop the move, and counts it once",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: notClaudeCode });
      await seedKeys(
        cx,
        [
          { value: SUB_A, plan: "subscription" },
          { value: API, plan: "api_key" },
        ],
        {
          rules: [
            {
              name: "three-an-hour",
              action: "allow",
              rateLimit: 3,
              rateLimitWindow: "hour",
              targets: [{ hostPattern: "127.0.0.1" }],
            },
          ],
        },
      );
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      // Three requests, each tried with A and served by the API key.
      for (let sent = 1; sent <= 3; sent += 1) {
        const res = await send(gw.origin, cx, url);
        expect(res.status).toBe(200);
      }
      expect(credentials(upstream)).toEqual([
        SUB_A,
        API,
        SUB_A,
        API,
        SUB_A,
        API,
      ]);

      // The fourth is the rule's: each request counted once, not per try.
      const fourth = await send(gw.origin, cx, url);
      expect(fourth.status).toBe(429);
      expect(fourth.json()).toMatchObject({ error: "rate_limited" });
      expect(upstream.requests()).toHaveLength(6);
    },
  );

  scenario(
    "each try of an unclaimed account counts toward its hourly cap",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: notClaudeCode });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      await cx.db.prisma.organization.update({
        where: { id: cx.ids.org },
        data: { unclaimedUntil: new Date("2031-03-09T12:00:00Z") },
      });
      const gw = await cx.startGateway();
      const url = upstream.url("/v1/messages");

      // One send that names B, then requests that each send twice (A is
      // refused, B serves), to one under the cap.
      const pinned = await send(gw.origin, cx, url, {
        headers: { "x-onecli-service-id": idOf(cx, 1) },
      });
      expect(pinned.status).toBe(200);
      const twice = (UNCLAIMED_CALLS_PER_HOUR - 2) / 2;
      for (let sent = 1; sent <= twice; sent += 1) {
        const res = await send(gw.origin, cx, url);
        expect(res.status).toBe(200);
      }
      expect(upstream.requests()).toHaveLength(UNCLAIMED_CALLS_PER_HOUR - 1);

      // A's try is the last call of the hour. B's would be one past it.
      const last = await send(gw.origin, cx, url);
      expect(last.status).toBe(429);
      expect(last.json()).toMatchObject({ error: "unclaimed_rate_limited" });
      expect(upstream.requests()).toHaveLength(UNCLAIMED_CALLS_PER_HOUR);
      expect(credentials(upstream).at(-1)).toBe(SUB_A);
    },
  );

  scenario("a request that names its key is never moved", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, { [SUB_B]: windowUsedUp(3600) });
    await seedKeys(cx, [
      { value: SUB_A, plan: "subscription" },
      { value: SUB_B, plan: "subscription" },
    ]);
    const gw = await cx.startGateway();
    const url = upstream.url("/v1/messages");
    const b = idOf(cx, 1);

    const byHeader = await send(gw.origin, cx, url, {
      headers: { "x-onecli-service-id": b },
    });
    const byUser = await send(gw.origin, cx, url, { user: `service-${b}` });

    expect(byHeader.status).toBe(429);
    expect(byUser.status).toBe(429);
    // Pinned twice, even while B rests after the first refusal.
    expect(credentials(upstream)).toEqual([SUB_B, SUB_B]);
  });

  scenario(
    "an unreadable key is passed over, and with none readable the first by rank is named",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await seedKeys(cx, [
        { value: API, plan: "api_key" },
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      // A, first by rank, cannot be read.
      await cx.db.prisma.secret.update({
        where: { id: idOf(cx, 1) },
        data: { encryptedValue: CORRUPT },
      });
      const gw = await cx.startGateway();
      const call = () =>
        throughMitm(gw.origin, {
          authority: upstream.authority,
          path: "/v1/messages",
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
          headers: { "x-api-key": "placeholder" },
        });

      const res = await call();
      expect(res.status).toBe(200);
      expect(res.header("x-onecli-credential")).toBeUndefined();
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("authorization")).toBe(`Bearer ${SUB_B}`);

      // None readable: the request goes without, naming A.
      for (const i of [0, 2]) {
        await cx.db.prisma.secret.update({
          where: { id: idOf(cx, i) },
          data: { encryptedValue: CORRUPT },
        });
      }
      await gw.terminate();
      upstream.respond({ status: 401, body: '{"error":"no key"}' });
      const again = await cx.startGateway({ env: DOOR_ENV });
      // A shared cache outlives the first gateway: read the keys again.
      const flushed = await fetch(`${again.origin}/internal/cache/invalidate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gateway-secret": DOOR_SECRET,
        },
        body: JSON.stringify({ workspaceIds: [cx.ids.vault] }),
      });
      expect(flushed.status).toBe(200);
      const none = await throughMitm(again.origin, {
        authority: upstream.authority,
        path: "/v1/messages",
        token: cx.ids.sessionToken,
        caPath: again.caPath,
      });
      expect(none.status).toBe(401);
      expect(none.json()).toMatchObject({
        error: "credential_unavailable",
        service_id: idOf(cx, 1),
      });
    },
  );

  scenario("each try is its own Activity row, naming its key", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, { [SUB_A]: windowUsedUp(3600) });
    await seedKeys(cx, [
      { value: SUB_A, plan: "subscription" },
      { value: SUB_B, plan: "subscription" },
    ]);
    const gw = await cx.startGateway();

    const res = await send(gw.origin, cx, upstream.url("/v1/messages"));
    expect(res.status).toBe(200);
    expect((await gw.terminate()).code).toBe(0);

    const rows = await cx.db.prisma.$queryRawUnsafe<
      Array<{ service_ids: string[]; status: number }>
    >(
      `SELECT service_ids, status FROM request_logs
        WHERE vault_id = $1 ORDER BY created_at`,
      cx.ids.vault,
    );
    expect(rows.map((r) => r.service_ids)).toEqual([
      [idOf(cx, 0)],
      [idOf(cx, 1)],
    ]);
    expect(rows.map((r) => r.status)).toEqual([429, 200]);
  });

  scenario("OpenAI keys have no chain", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({
      status: 429,
      body: '{"error":{"type":"rate_limit_exceeded"}}',
    });
    await cx.seed({
      permitAll: true,
      secrets: [
        { type: "openai", hostPattern: "127.0.0.1", value: "sk-e2e-one" },
        { type: "openai", hostPattern: "127.0.0.1", value: "sk-e2e-two" },
      ],
    });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/chat/completions"),
      method: "POST",
      token: cx.ids.sessionToken,
      body: "{}",
    });

    expect(res.status).toBe(429);
    expect(upstream.requests()).toHaveLength(1);
  });
});
