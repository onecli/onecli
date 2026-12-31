import { describe, expect } from "vitest";

import { DOOR_ENV, DOOR_SECRET } from "../src/api.js";
import {
  answerByKey,
  credentials,
  idOf,
  revoked,
  seedKeys,
  send,
  windowUsedUp,
} from "../src/llm-keys.js";
import { scenario } from "../src/scenario.js";

/**
 * The api's door to the rests of an organization's LLM keys
 * (`GET /internal/llm-rests`, `DELETE /internal/llm-rests/{keyId}`), through
 * the real binary.
 *
 * - A real refusal rests a key, and the read lists it with its reason.
 * - A refused sign-in rests the value that was sent only: once the value
 *   moves on, it reads as awake and the next call goes with it.
 * - A wake ends the rest: the next call goes with that key again.
 * - The organization fences both: another one reads nothing and wakes
 *   nothing.
 * - Only the shared secret opens the door, and a bad query is a 400.
 *
 * Hermetic: the upstream is a local stub.
 */

const SUB_A = "sk-ant-oat01-e2e-rests-a";
const SUB_B = "sk-ant-oat01-e2e-rests-b";
const SECRET = { "x-gateway-secret": DOOR_SECRET };

const read = (
  origin: string,
  query: string,
  headers: Record<string, string> = SECRET,
) => fetch(`${origin}/internal/llm-rests?${query}`, { headers });

const wake = (
  origin: string,
  keyId: string,
  organizationId: string,
  headers: Record<string, string> = SECRET,
) =>
  fetch(
    `${origin}/internal/llm-rests/${encodeURIComponent(keyId)}?organizationId=${encodeURIComponent(organizationId)}`,
    { method: "DELETE", headers },
  );

describe("the rests of LLM keys", () => {
  scenario(
    "a refused key is listed with its reason, and a wake sends the next call with it",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: windowUsedUp(3600) });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway({ env: DOOR_ENV });
      const url = upstream.url("/v1/messages");
      const a = idOf(cx, 0);
      const b = idOf(cx, 1);
      const query = `organizationId=${cx.ids.org}&keyIds=${a},${b}`;

      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B]);

      const res = await read(gw.origin, query);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        rests: { keyId: string; wakesAtMs: number; reason: string | null }[];
      };
      expect(body.rests).toEqual([
        {
          keyId: a,
          wakesAtMs: expect.any(Number),
          reason: "plan_limit_reached",
        },
      ]);
      const wakesAt = body.rests[0]?.wakesAtMs ?? 0;
      expect(wakesAt).toBeGreaterThan(Date.now() + 3500 * 1000);
      expect(wakesAt).toBeLessThanOrEqual(Date.now() + 3600 * 1000);

      // Another organization reads nothing and wakes nothing.
      const other = `organizationId=other-${cx.ids.org}&keyIds=${a},${b}`;
      expect(await (await read(gw.origin, other)).json()).toEqual({
        rests: [],
      });
      expect((await wake(gw.origin, a, `other-${cx.ids.org}`)).status).toBe(
        204,
      );
      expect(
        ((await (await read(gw.origin, query)).json()) as typeof body).rests,
      ).toHaveLength(1);

      // A wake, then the next call starts at A again. A second wake is fine.
      answerByKey(upstream, {});
      expect((await wake(gw.origin, a, cx.ids.org)).status).toBe(204);
      expect((await wake(gw.origin, a, cx.ids.org)).status).toBe(204);
      expect(await (await read(gw.origin, query)).json()).toEqual({
        rests: [],
      });
      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_A]);
    },
  );

  scenario("a revoked key rests as key_refused", async (cx) => {
    const upstream = await cx.upstream();
    answerByKey(upstream, { [SUB_A]: revoked });
    await seedKeys(cx, [
      { value: SUB_A, plan: "subscription" },
      { value: SUB_B, plan: "subscription" },
    ]);
    const gw = await cx.startGateway({ env: DOOR_ENV });
    const a = idOf(cx, 0);

    expect(
      (await send(gw.origin, cx, upstream.url("/v1/messages"))).status,
    ).toBe(200);
    const res = await read(
      gw.origin,
      `organizationId=${cx.ids.org}&keyIds=${a}`,
    );
    expect(await res.json()).toEqual({
      rests: [
        { keyId: a, wakesAtMs: expect.any(Number), reason: "key_refused" },
      ],
    });
  });

  scenario(
    "a refused sign-in rests only the value that was sent: a new value is tried at once",
    async (cx) => {
      const upstream = await cx.upstream();
      answerByKey(upstream, { [SUB_A]: revoked });
      await seedKeys(cx, [
        { value: SUB_A, plan: "subscription" },
        { value: SUB_B, plan: "subscription" },
      ]);
      const gw = await cx.startGateway({ env: DOOR_ENV });
      const url = upstream.url("/v1/messages");
      const a = idOf(cx, 0);
      const query = `organizationId=${cx.ids.org}&keyIds=${a}`;
      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B]);

      // A's value moves on (a person's new value, or its refresh), as the
      // api writes it: the next version, then the vault's flush. The old
      // value's refusal no longer holds, and nothing woke it.
      answerByKey(upstream, {});
      await cx.db.prisma.secret.update({
        where: { id: a },
        data: { currentVersion: { increment: 1 } },
      });
      const flush = await fetch(`${gw.origin}/internal/cache/invalidate`, {
        method: "POST",
        headers: { "content-type": "application/json", ...SECRET },
        body: JSON.stringify({ workspaceIds: [cx.ids.vault] }),
      });
      expect(flush.status).toBe(200);
      expect(await (await read(gw.origin, query)).json()).toEqual({
        rests: [],
      });
      expect((await send(gw.origin, cx, url)).status).toBe(200);
      expect(credentials(upstream)).toEqual([SUB_A, SUB_B, SUB_A]);
    },
  );

  scenario(
    "only the secret opens the door, and a bad query is refused",
    async (cx) => {
      await cx.seed({});
      const gw = await cx.startGateway({ env: DOOR_ENV });
      const query = `organizationId=${cx.ids.org}&keyIds=a`;

      const noSecret: Record<string, string>[] = [
        {},
        { "x-gateway-secret": "wrong" },
      ];
      for (const headers of noSecret) {
        expect((await read(gw.origin, query, headers)).status).toBe(401);
        expect((await wake(gw.origin, "a", cx.ids.org, headers)).status).toBe(
          401,
        );
      }

      const tooMany = Array.from({ length: 101 }, (_, i) => `k${String(i)}`);
      for (const bad of [
        "keyIds=a",
        `organizationId=${cx.ids.org}`,
        `organizationId=${cx.ids.org}&keyIds=a,,b`,
        `organizationId=${cx.ids.org}&keyIds=${tooMany.join(",")}`,
        `organizationId=${cx.ids.org}&keyIds=a&workspaceId=w`,
      ]) {
        const res = await read(gw.origin, bad);
        expect(res.status, bad).toBe(400);
        expect(await res.json()).toMatchObject({
          error: { code: "INVALID_QUERY" },
        });
      }
      const noOrg = await fetch(`${gw.origin}/internal/llm-rests/a`, {
        method: "DELETE",
        headers: SECRET,
      });
      expect(noOrg.status).toBe(400);
    },
  );
});
