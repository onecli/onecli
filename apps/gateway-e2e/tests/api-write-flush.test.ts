import { describe, expect, onTestFinished } from "vitest";

import {
  DOOR_ENV,
  DOOR_SECRET,
  SIGNED_IN_PERSON,
  recordFetch,
  startApiApp,
} from "../src/api.js";
import { addAuthKey, signInDevice } from "../src/identity.js";
import { callOnTunnel, openTunnel } from "../src/mitm.js";
import { stringFields, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { startSession } from "../src/session.js";

/**
 * A write through the real API reaches the gateway at once, with nobody
 * flushing by hand.
 *
 * The gateway keeps what a session may use for up to a minute, and a
 * request inside a connection that is already open is answered from that
 * copy. So "at once" rests on the API telling the gateway after its write.
 * Other files show what the gateway does AFTER a flush, and flush by hand.
 * These scenes make the write through the API's own routes, in this process
 * and on the scenario's database, and then make the very next request:
 *
 * - a service taken off a session (`DELETE
 *   /v2/agent-sessions/{id}/services/{serviceId}`): the next call goes out
 *   without it;
 * - a service's permission changed (`PUT /v2/services/{id}/permissions`),
 *   allow to never and back: the next call follows it each time;
 * - a machine paused and turned on again (`PATCH /v2/machines/{id}`): the
 *   next call of a session it started, on a connection opened before the
 *   pause, is told paused, and the same token works again when it is
 *   turned on. A new connection would prove nothing here: it asks the
 *   database every time;
 * - a person's device signed out (`DELETE /v2/me/devices/{id}`): the next
 *   call of a session it started, on a connection opened before, is told
 *   the session is over.
 *
 * Not here: a person taken off a vault or out of the organization. Those
 * routes are the private API's, which this suite does not mount. What the
 * gateway does once it is told is in `held-call-session-over.test.ts` (a
 * request on a connection opened before the session ended).
 *
 * Ending a session (`DELETE /v2/agent-sessions/{id}`) is in
 * `session-end.test.ts`, a replaced value in `internal-flush.test.ts`.
 *
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-api-write-flush";

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

/** The gateway with its door open, and the real API app that knows it. */
const world = async (cx: Cx) => {
  const upstream = await cx.upstream();
  upstream.respond({ status: 200, body: "{}" });
  await cx.seed(WORLD);
  const gw = await cx.startGateway({ env: DOOR_ENV });
  const { app, restore } = await startApiApp(cx, gw, {
    internalSecret: DOOR_SECRET,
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
  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: person,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  /** The key the upstream saw on one new request of a session (the
   * scenario's own unless another's token is given), or the refusal's
   * status. */
  const proxied = async (
    token = cx.ids.sessionToken,
  ): Promise<string | number> => {
    const before = upstream.requests().length;
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token,
    });
    if (res.status !== 200) return res.status;
    const seen = await upstream.waitForRequests(before + 1);
    return seen[before]?.header("x-test-key") ?? "no key";
  };
  const secretId = `${cx.ids.vault}-sec-0`;
  return { call, proxied, secretId, outgoing: recorder.calls, gw };
};

/** The path of every call the API made since `from`. */
const flushesSince = (outgoing: ReadonlyArray<{ url: string }>, from: number) =>
  outgoing.slice(from).map((c) => new URL(c.url).pathname);

const PAUSED = {
  error: "session_paused",
  message:
    "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.",
};

/**
 * A machine paused and turned on again through the API's route, seen by a
 * session it started. The pause is asked of a connection that was open
 * before it, which is answered from the gateway's copy: only the API's
 * flush makes that answer "paused". A machine reaches one vault, and only
 * that one is flushed.
 */
const pausedAndTurnedOn = async (
  cx: Cx,
  machine: string,
  { call, outgoing, gw }: Awaited<ReturnType<typeof world>>,
) => {
  const upstream = await cx.upstreamTls();
  upstream.respond({ status: 200, body: "{}" });
  const authKey = await addAuthKey(cx, machine);
  const session = await startSession(cx, "by-machine", {
    startedBy: { identity: machine, authKey: authKey.id },
    lists: [{ secret: `${cx.ids.vault}-sec-0` }],
  });
  const open = openTunnel(gw, session.token);
  const fresh = openTunnel(gw, session.token);
  const persons = openTunnel(gw, cx.ids.sessionToken);
  const patch = async (paused: boolean) => {
    const sent = outgoing.length;
    const res = await call("PATCH", `/v2/machines/${machine}`, { paused });
    expect(res.status, await res.clone().text()).toBe(200);
    // The API told the gateway, by its door and by nothing else, and named
    // the vault this machine reaches.
    const told = outgoing.slice(sent);
    expect(told.length, String(paused)).toBeGreaterThan(0);
    for (const flush of told) {
      expect(new URL(flush.url).pathname).toBe("/internal/cache/invalidate");
      expect(JSON.parse(flush.body), String(paused)).toEqual({
        workspaceIds: [cx.ids.vault],
      });
    }
  };
  try {
    expect((await callOnTunnel(open, upstream.authority)).status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-test-key")).toBe(SECRET);
    expect((await callOnTunnel(persons, upstream.authority)).status).toBe(200);

    await patch(true);
    // The connection opened before the pause: told paused, nothing sent.
    const after = await callOnTunnel(open, upstream.authority);
    expect(after.status).toBe(401);
    expect(JSON.parse(after.body)).toEqual(PAUSED);
    // The person's session on the same vault works throughout.
    expect((await callOnTunnel(persons, upstream.authority)).status).toBe(200);
    expect(upstream.requests()).toHaveLength(3);

    await patch(false);
    expect((await callOnTunnel(fresh, upstream.authority)).status).toBe(200);
    const sent = await upstream.waitForRequests(4);
    expect(sent[3]?.header("x-test-key")).toBe(SECRET);
  } finally {
    await Promise.all([open.close(), fresh.close(), persons.close()]);
  }
};

describe("a write through the API reaches the gateway with no flush by hand", () => {
  scenario(
    "a service taken off a session: the very next call goes out without it",
    async (cx) => {
      const { call, proxied, secretId, outgoing } = await world(cx);
      expect(await proxied()).toBe(SECRET);

      const sent = outgoing.length;
      const res = await call(
        "DELETE",
        `/v2/agent-sessions/${cx.ids.session}/services/${secretId}`,
      );
      expect(res.status, await res.clone().text()).toBe(204);

      expect(await proxied()).toBe("no key");
      expect(flushesSince(outgoing, sent)).toEqual([
        "/internal/cache/invalidate",
      ]);
    },
  );

  scenario(
    "a permission set to never and back to allow: the very next call follows it each time",
    async (cx) => {
      const { call, proxied, secretId, outgoing } = await world(cx);
      expect(await proxied()).toBe(SECRET);

      for (const [level, expected] of [
        ["never", "no key"],
        ["allow", SECRET],
      ] as const) {
        const sent = outgoing.length;
        const res = await call("PUT", `/v2/services/${secretId}/permissions`, {
          service: level,
          tools: [],
        });
        expect(res.status, await res.clone().text()).toBe(200);
        expect(await proxied(), level).toBe(expected);
        // The API told the gateway, by its door and by nothing else.
        const told = flushesSince(outgoing, sent);
        expect(told.length, level).toBeGreaterThan(0);
        expect(new Set(told), level).toEqual(
          new Set(["/internal/cache/invalidate"]),
        );
      }
    },
  );

  scenario(
    "a machine paused and turned on again: a connection its session already had open is told at once",
    async (cx) => {
      const made = await world(cx);
      // The machine through the API's own route, by the signed-in person.
      const res = await made.call(
        "POST",
        `/v2/vaults/${cx.ids.vault}/machines`,
        { name: "ci-runner" },
      );
      expect(res.status, await res.clone().text()).toBe(201);
      const machine = stringFields(await res.json()).id;
      if (machine === undefined) throw new Error("the answer has no id");
      await pausedAndTurnedOn(cx, machine, made);
    },
  );

  scenario(
    "a person's device signed out: the organization is flushed, and a connection its session already had open is told the session is over",
    async (cx) => {
      const { call, outgoing, gw } = await world(cx);
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 200, body: "{}" });
      // The signed-in person's own device, so they may sign it out.
      const device = await signInDevice(cx, cx.ids.user, "dana-mbp");
      const session = await startSession(cx, "by-device", {
        startedBy: { identity: device.id, authKey: device.key.id },
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      const open = openTunnel(gw, session.token);
      const persons = openTunnel(gw, cx.ids.sessionToken);
      try {
        expect((await callOnTunnel(open, upstream.authority)).status).toBe(200);

        const sent = outgoing.length;
        const res = await call("DELETE", `/v2/me/devices/${device.id}`);
        expect(res.status, await res.clone().text()).toBe(204);
        // A device has no vault of its own: the flush names the
        // organization, and the gateway flushes each of its vaults.
        const told = outgoing.slice(sent);
        expect(told.length).toBeGreaterThan(0);
        for (const flush of told) {
          expect(new URL(flush.url).pathname).toBe(
            "/internal/cache/invalidate",
          );
          expect(JSON.parse(flush.body)).toEqual({
            organizationId: cx.ids.org,
          });
        }

        // Over, not paused: signing a device out ends its sessions.
        const after = await callOnTunnel(open, upstream.authority);
        expect(after.status).toBe(401);
        expect(JSON.parse(after.body)).toMatchObject({
          error: "session_over",
        });
        // The person's session on the same vault works throughout.
        expect((await callOnTunnel(persons, upstream.authority)).status).toBe(
          200,
        );
        expect(upstream.requests()).toHaveLength(2);
      } finally {
        await Promise.all([open.close(), persons.close()]);
      }
    },
  );
});
