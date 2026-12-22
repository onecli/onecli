import { describe, expect, onTestFinished, vi } from "vitest";

import { SIGNED_IN_PERSON, recordFetch, startApiApp } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import { E2E_PEPPER, newToken, storedHash } from "../src/credentials.js";
import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { addPerson, endSession, startSession } from "../src/session.js";

/**
 * When an agent session stops working, seen from the real gateway.
 *
 * A session works while it is not ended, not expired, and the person who
 * started it can still use its vault. The gateway looks the session up on
 * every request, so each of these holds on the very next one, with no
 * flush.
 *
 * - Ended: its token is refused on both ways into the proxy. Another
 *   session of the same vault keeps working.
 * - Its starter leaves the organization: the same.
 * - A session that is used has its last use recorded.
 *
 * The first group changes the rows by hand, as the API changes them
 * (`ended_at`, the starter's membership), and tells the gateway nothing.
 * The second group does the same through the real API
 * (`POST`, `PATCH` and `DELETE /v2/agent-sessions`, a revoked key).
 *
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-session-end-value";

const WORLD = {
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

describe("a session that is over", () => {
  scenario(
    "an ended session's token is refused on the next request, and its neighbour's is not",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(WORLD);
      const neighbour = await startSession(cx, "neighbour", {
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      const gw = await cx.startGateway();
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;

      // Before: both get through, with the key.
      expect(await proxied(cx.ids.sessionToken)).toBe(200);
      expect(await proxied(neighbour.token)).toBe(200);
      const seen = await upstream.waitForRequests(2);
      expect(seen.map((r) => r.header("x-test-key"))).toEqual([SECRET, SECRET]);

      await endSession(cx.db.prisma, cx.ids.session);

      // The very next request, on both ways into the proxy.
      expect(await proxied(cx.ids.sessionToken)).toBe(407);
      expect(
        (
          await connectThroughProxy(gw.origin, upstream.authority, {
            token: cx.ids.sessionToken,
          })
        ).status,
      ).toBe(407);
      // The other session of the vault is untouched.
      expect(await proxied(neighbour.token)).toBe(200);
      expect(upstream.requests()).toHaveLength(3);
    },
  );

  scenario(
    "an agent that calls on after its session ended does not get its address blocked",
    async (cx) => {
      // Twenty refused credentials in a minute block an address for five.
      // A session lasts an hour, and an agent whose session ended keeps
      // calling: that is not a guess, and it must not get every live session
      // on the same machine refused. Only the right token of a stopped
      // session is spared. Its id under a wrong secret is a guess and counts.
      const upstream = await cx.upstream();
      await cx.seed(WORLD);
      const neighbour = await startSession(cx, "neighbour", {
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      const gw = await cx.startGateway();
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;
      await endSession(cx.db.prisma, cx.ids.session);

      const ended: number[] = [];
      for (let i = 0; i < 25; i += 1) {
        ended.push(await proxied(cx.ids.sessionToken));
      }
      expect(new Set(ended)).toEqual(new Set([407]));
      expect(await proxied(neighbour.token)).toBe(200);
      expect(gw.logs()).toContain('"kind":"stopped"');
      expect(gw.logs()).not.toContain("address blocked");

      // The ended session's id with another secret: twenty of those block.
      const last = cx.ids.sessionToken.slice(-1);
      const guess = `${cx.ids.sessionToken.slice(0, -1)}${last === "A" ? "B" : "A"}`;
      const guessed: number[] = [];
      for (let i = 0; i < 20; i += 1) guessed.push(await proxied(guess));
      expect(new Set(guessed)).toEqual(new Set([407]));
      expect(await proxied(neighbour.token)).toBe(429);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a session stops when the person who started it can no longer use the vault",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(WORLD);
      // A second owner starts a session of their own on the same vault.
      const second = await addPerson(cx, `${cx.ids.starter}-second`, "owner");
      const theirs = await startSession(cx, "theirs", {
        startedBy: second,
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      const gw = await cx.startGateway();
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;

      expect(await proxied(cx.ids.sessionToken)).toBe(200);
      expect(await proxied(theirs.token)).toBe(200);

      // The first person leaves the organization. Nobody ended anything:
      // the session row is as it was.
      await cx.db.prisma.organizationMember.delete({
        where: {
          organizationId_userId: {
            organizationId: cx.ids.org,
            userId: cx.ids.starter,
          },
        },
      });

      expect(await proxied(cx.ids.sessionToken)).toBe(407);
      expect(await proxied(theirs.token)).toBe(200);
      const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
        where: { id: cx.ids.session },
        select: { endedAt: true },
      });
      expect(row.endedAt).toBeNull();
    },
  );

  scenario("a session's last use is recorded, and only its own", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(WORLD);
    const idle = await startSession(cx, "idle");
    const gw = await cx.startGateway();

    const lastUsed = async (id: string) =>
      (
        await cx.db.prisma.agentSession.findUniqueOrThrow({
          where: { id },
          select: { lastUsedAt: true },
        })
      ).lastUsedAt;
    expect(await lastUsed(cx.ids.session)).toBeNull();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });
    expect(res.status).toBe(200);

    await vi.waitFor(
      async () => {
        expect(await lastUsed(cx.ids.session)).not.toBeNull();
      },
      { timeout: 10_000, interval: 100 },
    );
    expect(await lastUsed(idle.id)).toBeNull();
  });
});

/**
 * The same through the real API, in this process and on the scenario's
 * database: the session service makes the rows and tells the gateway.
 */
describe("a session started, renamed and ended through the API", () => {
  const INTERNAL_SECRET = "e2e-session-end".repeat(3);

  /** The two fields of a start's answer these scenes use, checked. */
  const startedOf = (body: unknown): { id: string; token: string } => {
    if (
      typeof body === "object" &&
      body !== null &&
      "id" in body &&
      "token" in body &&
      typeof body.id === "string" &&
      typeof body.token === "string"
    ) {
      return { id: body.id, token: body.token };
    }
    throw new Error("a start answered without an id and a token");
  };

  const world = async (cx: Cx) => {
    const upstream = await cx.upstream();
    await cx.seed({ ...WORLD, withApiKey: true });
    const gw = await cx.startGateway({
      env: { GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET },
    });
    const { app, restore } = await startApiApp(cx, gw, {
      internalSecret: INTERNAL_SECRET,
    });
    const recorder = recordFetch();
    onTestFinished(async () => {
      recorder.stop();
      await restore();
    });
    const person = {
      authorization: SIGNED_IN_PERSON,
      "x-organization-id": cx.ids.org,
      "content-type": "application/json",
    };
    const call = (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = person,
    ) =>
      app.request(path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    /** Start a session on the scenario's vault that lists all it holds. */
    const start = async (
      name: string,
      headers: Record<string, string> = person,
    ): Promise<{ id: string; token: string }> => {
      const res = await call(
        "POST",
        "/v2/agent-sessions",
        { vaultId: cx.ids.vault, services: "all", name },
        headers,
      );
      expect(res.status, await res.clone().text()).toBe(201);
      return startedOf(await res.json());
    };
    /** The key the upstream saw on one request with this token, or the
     * refusal's status. */
    const proxied = async (token: string): Promise<string | number> => {
      const before = upstream.requests().length;
      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token,
      });
      if (res.status !== 200) return res.status;
      const seen = await upstream.waitForRequests(before + 1);
      return seen[before]?.header("x-test-key") ?? "no key";
    };
    return { gw, call, start, proxied, person, outgoing: recorder.calls };
  };

  scenario(
    "a session started through POST /v2/agent-sessions is found by the gateway from the hash the API stored",
    async (cx) => {
      const { start, proxied } = await world(cx);
      const session = await start("started-through-the-api");

      expect(session.token.startsWith("oc_agent_")).toBe(true);
      // The token is nowhere in the database: only its hash is.
      const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
        where: { id: session.id },
      });
      expect(JSON.stringify(row)).not.toContain(
        session.token.slice(session.token.lastIndexOf("_") + 1),
      );
      expect(await proxied(session.token)).toBe(SECRET);
    },
  );

  scenario(
    "DELETE /v2/agent-sessions/{id} ends it: 204, refused on the next request, its vault flushed at the gateway with nothing of the caller",
    async (cx) => {
      const { gw, call, start, proxied, outgoing } = await world(cx);
      const session = await start("to-be-ended");
      expect(await proxied(session.token)).toBe(SECRET);

      const sent = outgoing.length;
      const res = await call("DELETE", `/v2/agent-sessions/${session.id}`);
      expect(res.status).toBe(204);

      expect(await proxied(session.token)).toBe(407);
      // The scenario's own session, on the same vault, is untouched.
      expect(await proxied(cx.ids.sessionToken)).toBe(SECRET);
      // A flush by hand in the same window is the suite's, and is not
      // counted as the API's.
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      // The API told the gateway by its door, once, and only that: its
      // vault's cache is flushed, and nothing of the caller goes with it.
      const calls = outgoing.slice(sent);
      expect(calls).toHaveLength(1);
      for (const flush of calls) {
        expect(new URL(flush.url).pathname).toBe("/internal/cache/invalidate");
        expect(Object.keys(flush.headers).sort()).toEqual([
          "content-type",
          "x-gateway-secret",
        ]);
      }
      expect(calls.map((c) => c.body)).toEqual([
        JSON.stringify({ workspaceIds: [cx.ids.vault] }),
      ]);
      const told = outgoing.length;

      // Ending twice is fine, and tells the gateway nothing more.
      expect(
        (await call("DELETE", `/v2/agent-sessions/${session.id}`)).status,
      ).toBe(204);
      expect(outgoing).toHaveLength(told);
    },
  );

  scenario(
    "a rename (PATCH /v2/agent-sessions/{id}) is not an end: the token keeps working",
    async (cx) => {
      const { call, start, proxied } = await world(cx);
      const session = await start("first-name");
      expect(await proxied(session.token)).toBe(SECRET);

      const res = await call("PATCH", `/v2/agent-sessions/${session.id}`, {
        name: "second-name",
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ name: "second-name" });

      expect(await proxied(session.token)).toBe(SECRET);
    },
  );

  scenario(
    "revoking the key that started a session ends it in the same write",
    async (cx) => {
      const { call, start, proxied, person } = await world(cx);
      // A managing key of the person, written as the API stores one: the
      // scene is about what revoking it does, not about making it.
      const managing = newToken("oc_key_");
      const keyId = `${cx.ids.vault}-mk`;
      await cx.db.prisma.managingKey.create({
        data: {
          id: keyId,
          organizationId: cx.ids.org,
          userId: cx.ids.user,
          tokenId: managing.tokenId,
          secretHash: storedHash(managing.token, E2E_PEPPER),
          name: "e2e",
          permissions: ["manage"],
          createdVia: "api",
        },
      });
      const byKey = await start("started-by-a-key", {
        ...person,
        authorization: `Bearer ${managing.token}`,
      });
      const byPerson = await start("started-by-the-person");
      expect(await proxied(byKey.token)).toBe(SECRET);

      const res = await call("DELETE", `/v2/keys/${keyId}`);
      expect(res.status, await res.clone().text()).toBe(204);

      expect(await proxied(byKey.token)).toBe(407);
      const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
        where: { id: byKey.id },
      });
      expect(row.endedAt).not.toBeNull();
      // A session the same person started in the dashboard goes on.
      expect(await proxied(byPerson.token)).toBe(SECRET);
    },
  );
});
