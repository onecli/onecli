import { request } from "undici";
import { describe, expect } from "vitest";

import { useApiServices } from "../src/api.js";
import {
  decideApproval,
  flushVaultCache,
  waitForApproval,
} from "../src/control.js";
import { addSecret } from "../src/fixtures.js";
import { allowSecret, savePermissions } from "../src/permissions.js";
import { throughMitm } from "../src/mitm.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { PEPPER } from "../src/session.js";

/**
 * Several LLM keys of one provider in a session. The first in order goes on
 * with no question asked (`llm-key-chain.test.ts` covers the order and the
 * moves); a request can name another for itself alone, with the
 * `x-onecli-service-id` header or the `service-<id>` proxy username.
 */

/** Long enough to tell a held call from one that went at once. */
const HOLD_MS = 300;

const API_KEY = "sk-ant-api03-e2e-default";
const OAUTH = "sk-ant-oat01-e2e-pinned";

/** A ciphertext in the stored 3-part shape that no key decrypts. */
const CORRUPT = "AAAA:BBBB:CCCC";

/** Make the `index`th seeded key's stored value unreadable. */
const corrupt = (cx: Cx, index: number) =>
  cx.db.prisma.secret.update({
    where: { id: `${cx.ids.vault}-sec-${String(index)}` },
    data: { encryptedValue: CORRUPT },
  });

/** An Anthropic API key (`-sec-0`, the lower id) and an OAuth token (`-sec-1`). */
const seedTwoAnthropic = (cx: Cx) =>
  cx.seed({
    permitAll: true,
    secrets: [
      { type: "anthropic", hostPattern: "127.0.0.1", value: API_KEY },
      { type: "anthropic", hostPattern: "127.0.0.1", value: OAUTH },
    ],
  });

/** The ids of the two keys `seedTwoAnthropic` adds, the default first. */
const ids = (cx: Cx): [string, string] => [
  `${cx.ids.vault}-sec-0`,
  `${cx.ids.vault}-sec-1`,
];

interface Choice {
  readonly id: string;
  readonly provider: string;
}

const isChoice = (value: unknown): value is Choice =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  "provider" in value &&
  typeof value.provider === "string";

/** The services a reply lists, after checking each is one. */
const choices = (value: unknown): Choice[] => {
  if (!Array.isArray(value) || !value.every(isChoice)) {
    throw new Error(`not a list of services: ${JSON.stringify(value)}`);
  }
  return value;
};

describe("choosing among LLM keys of one provider", () => {
  scenario(
    "unpinned, the default goes on, and both keys are listed",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedTwoAnthropic(cx);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/messages"),
        token: cx.ids.sessionToken,
        headers: { "x-api-key": "placeholder" },
      });

      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-api-key")).toBe(API_KEY);
      expect(seen?.header("authorization")).toBeUndefined();
      const listed = choices(
        JSON.parse(res.header("x-onecli-services") ?? "[]"),
      );
      expect(listed.map((c) => c.id).sort()).toEqual(ids(cx));
      expect(listed.every((c) => c.provider === "anthropic")).toBe(true);
    },
  );

  scenario("one key of the provider is not listed", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [{ type: "anthropic", hostPattern: "127.0.0.1", value: OAUTH }],
    });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/messages"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(200);
    expect(res.header("x-onecli-services")).toBeUndefined();
  });

  scenario(
    "the header or the proxy username puts the other key on, in its own shape",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedTwoAnthropic(cx);
      const gw = await cx.startGateway();
      const [, other] = ids(cx);

      const pins = [
        { headers: { "x-onecli-service-id": other } },
        { user: `service-${other}` },
      ];
      for (const pin of pins) {
        const res = await throughProxy(gw.origin, {
          url: upstream.url("/v1/messages"),
          token: cx.ids.sessionToken,
          ...pin,
          headers: { "x-api-key": "placeholder", ...pin.headers },
        });
        expect(res.status).toBe(200);
      }

      const seen = await upstream.waitForRequests(2);
      for (const req of seen) {
        expect(req.header("authorization")).toBe(`Bearer ${OAUTH}`);
        expect(req.header("anthropic-beta")).toBe("oauth-2025-04-20");
        expect(req.header("x-api-key")).toBeUndefined();
        // The pin is a gateway instruction, never forwarded.
        expect(req.header("x-onecli-service-id")).toBeUndefined();
      }
    },
  );

  scenario(
    "a proxy username naming nothing here leaves the default",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedTwoAnthropic(cx);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/messages"),
        token: cx.ids.sessionToken,
        user: "service-one-for-another-host",
        headers: { "x-api-key": "placeholder" },
      });

      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-api-key")).toBe(API_KEY);
    },
  );

  /**
   * A header that names no key of the session is refused, never sent with
   * another key: a mistyped id, and a key of the vault the session was not
   * given.
   */
  scenario(
    "a header naming a key the session lacks is a 404 listing its keys",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedTwoAnthropic(cx);
      const unlisted = `${cx.ids.vault}-a-unlisted`;
      await addSecret(
        cx.db.prisma,
        cx.ids,
        {
          type: "anthropic",
          hostPattern: "127.0.0.1",
          value: "sk-ant-api03-e2e-unlisted",
        },
        unlisted,
      );
      const gw = await cx.startGateway();

      for (const pin of [`${cx.ids.vault}-sec-9`, unlisted]) {
        const res = await throughProxy(gw.origin, {
          url: upstream.url("/v1/messages"),
          token: cx.ids.sessionToken,
          headers: { "x-onecli-service-id": pin },
        });
        expect(res.status).toBe(404);
        const body = res.json();
        expect(body).toMatchObject({ error: "service_not_found" });
        const listed =
          typeof body === "object" && body !== null && "services" in body
            ? choices(body.services)
            : [];
        expect(listed.map((c) => c.id).sort()).toEqual(ids(cx));
        expect(res.body).not.toContain("sk-ant-");
      }
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  /**
   * A key a person set to ask is held when a request names it, then goes
   * on once approved: naming a key never goes round its permission. The
   * default, allowed, goes at once.
   */
  scenario("a named key at ask is held for a person", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      withApiKey: true,
      secrets: [
        { type: "anthropic", hostPattern: "127.0.0.1", value: API_KEY },
        { type: "anthropic", hostPattern: "127.0.0.1", value: OAUTH },
      ],
    });
    const gw = await cx.startGateway();
    await useApiServices(cx, gw.origin);
    const [byDefault, other] = ids(cx);
    await allowSecret(cx, cx.ids.vault, byDefault);
    await savePermissions(
      cx,
      cx.ids.vault,
      { table: "secret", id: other },
      { service: "ask", tools: [] },
    );
    await flushVaultCache(gw.origin, cx.ids.apiKey);
    const call = (headers: Record<string, string>) => ({
      url: upstream.url("/v1/messages"),
      token: cx.ids.sessionToken,
      headers: { "x-api-key": "placeholder", ...headers },
    });

    const unpinned = await throughProxy(gw.origin, call({}));
    expect(unpinned.status).toBe(200);

    const held = await startHeldRequest(
      gw.origin,
      call({ "x-onecli-service-id": other }),
      HOLD_MS,
    );
    const approval = await waitForApproval(gw, cx.ids.apiKey);
    expect(upstream.requests()).toHaveLength(1);
    await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");
    expect((await held.response).status).toBe(200);

    const [first, second] = await upstream.waitForRequests(2);
    expect(first?.header("x-api-key")).toBe(API_KEY);
    expect(second?.header("authorization")).toBe(`Bearer ${OAUTH}`);
    expect(second?.header("x-api-key")).toBeUndefined();
  });

  scenario("an OpenAI pin puts the other key on", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        { type: "openai", hostPattern: "127.0.0.1", value: "sk-e2e-default" },
        { type: "openai", hostPattern: "127.0.0.1", value: "sk-e2e-pinned" },
      ],
    });
    const gw = await cx.startGateway();
    const [, other] = ids(cx);

    const pins: Array<Record<string, string>> = [
      {},
      { "x-onecli-service-id": other },
    ];
    for (const headers of pins) {
      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/chat/completions"),
        token: cx.ids.sessionToken,
        headers,
      });
      expect(res.status).toBe(200);
    }

    const seen = await upstream.waitForRequests(2);
    expect(seen.map((r) => r.header("authorization"))).toEqual([
      "Bearer sk-e2e-default",
      "Bearer sk-e2e-pinned",
    ]);
  });

  scenario("the address form takes the header pin", async (cx) => {
    const upstream = await cx.upstreamTls();
    await seedTwoAnthropic(cx);
    const gw = await cx.startGateway({ env: PEPPER });
    const [, other] = ids(cx);

    const res = await request(
      `${gw.origin}/r/${upstream.authority}/v1/messages`,
      {
        headers: {
          authorization: `Bearer ${cx.ids.sessionToken}`,
          "x-onecli-service-id": other,
        },
      },
    );
    await res.body.text();

    expect(res.statusCode).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("authorization")).toBe(`Bearer ${OAUTH}`);
    expect(seen?.header("x-api-key")).toBeUndefined();
  });

  /**
   * A key that cannot be read stays the one a request chose: a request
   * naming it goes with no key and is told so, never with the default in
   * its place. A request naming none is untouched by it.
   */
  scenario(
    "a named key that cannot be read is not replaced by the default",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 401, body: '{"error":"no key"}' });
      await seedTwoAnthropic(cx);
      await corrupt(cx, 1);
      const gw = await cx.startGateway();
      const [, other] = ids(cx);
      const call = (pin: { headers?: Record<string, string>; user?: string }) =>
        throughMitm(gw.origin, {
          authority: upstream.authority,
          path: "/v1/messages",
          token: cx.ids.sessionToken,
          caPath: gw.caPath,
          ...pin,
        });

      for (const pin of [
        { headers: { "x-onecli-service-id": other } },
        { user: `service-${other}` },
      ]) {
        const res = await call(pin);
        expect(res.status).toBe(401);
        expect(res.json()).toMatchObject({
          error: "credential_unavailable",
          service_id: other,
        });
        expect(res.header("x-onecli-credential")).toBe("unavailable");
      }
      const unnamed = await call({});
      expect(unnamed.header("x-onecli-credential")).toBeUndefined();

      const [byHeader, byUser, byDefault] = await upstream.waitForRequests(3);
      for (const seen of [byHeader, byUser]) {
        expect(seen?.header("x-api-key")).toBeUndefined();
        expect(seen?.header("authorization")).toBeUndefined();
      }
      expect(byDefault?.header("x-api-key")).toBe(API_KEY);
    },
  );

  /**
   * A default that cannot be read holds back no request. One naming the
   * other key goes with it and is not told of the default. One naming none
   * passes over the unreadable key and goes with the next one.
   */
  scenario(
    "a default that cannot be read does not hold back a request naming another key",
    async (cx) => {
      const upstream = await cx.upstream();
      await seedTwoAnthropic(cx);
      await corrupt(cx, 0);
      const gw = await cx.startGateway();
      const [, other] = ids(cx);

      const named = await throughProxy(gw.origin, {
        url: upstream.url("/v1/messages"),
        token: cx.ids.sessionToken,
        headers: { "x-onecli-service-id": other },
      });
      expect(named.status).toBe(200);
      expect(named.header("x-onecli-credential")).toBeUndefined();
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("authorization")).toBe(`Bearer ${OAUTH}`);

      // One naming none passes over the unreadable key to the next.
      const unnamed = await throughProxy(gw.origin, {
        url: upstream.url("/v1/messages"),
        token: cx.ids.sessionToken,
      });
      expect(unnamed.status).toBe(200);
      expect(unnamed.header("x-onecli-credential")).toBeUndefined();
      const [, next] = await upstream.waitForRequests(2);
      expect(next?.header("authorization")).toBe(`Bearer ${OAUTH}`);
    },
  );
});
