import { describe, expect, vi } from "vitest";

import { flushVaultCache } from "../src/control.js";
import {
  addAuthKey,
  addMachine,
  deleteMachine,
  setMachinePaused,
  signInDevice,
} from "../src/identity.js";
import { callOnTunnel as callOn, openTunnel as tunnelOf } from "../src/mitm.js";
import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import {
  addPerson,
  everythingIn,
  startSession,
  type StartedSession,
} from "../src/session.js";
import { openWebSocket } from "../src/websocket.js";

/**
 * Agent sessions an identity started, through the real binary.
 *
 * Such a session works only while its identity may use the vault now: a
 * machine identity while it is not paused and not deleted, a person's
 * device while its person can still use the vault.
 *
 * - A paused machine: a request on a connection opened before the pause is
 *   answered `session_paused`, a new connection gets the 407 of every
 *   refused token, an open WebSocket is closed with the same word, and the
 *   same token works again when the machine is turned on. Nobody ended
 *   anything.
 * - A deleted machine: the API ends its sessions, so they are over, and
 *   stay over.
 * - A device whose person leaves the organization stops on the very next
 *   request, with nobody telling the gateway.
 *
 * A session a person started on the same vault works throughout.
 *
 * The identity, its key, the session, a pause and a delete are written by
 * the API's own services. The flush the API sends after such a write is
 * sent by hand: `api-write-flush.test.ts` shows the API sending it.
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-identity-sessions";

const PAUSED = {
  error: "session_paused",
  message:
    "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.",
};

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
};

/** A session an identity started with one of its keys, listing everything
 * the scenario's vault holds. */
const startedWith = async (
  cx: Cx,
  identity: string,
  key: string,
): Promise<StartedSession> =>
  startSession(cx, "by-identity", {
    startedBy: { identity, authKey: key },
    lists: await everythingIn(cx.db.prisma, cx.ids.vault),
  });

/** A machine of the scenario's vault, and a session it started. */
const startedByMachine = async (
  cx: Cx,
): Promise<{ identity: string; session: StartedSession }> => {
  const identity = await addMachine(cx, "ci-runner");
  const authKey = await addAuthKey(cx, identity);
  return { identity, session: await startedWith(cx, identity, authKey.id) };
};

describe("an agent session an identity started", () => {
  scenario(
    "a machine: paused is told paused on an open connection, and the same token works when it is turned on",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 200, body: "{}" });
      await cx.seed(WORLD);
      const { identity, session } = await startedByMachine(cx);
      const gw = await cx.startGateway();
      const first = tunnelOf(gw, session.token);
      const second = tunnelOf(gw, session.token);
      const persons = tunnelOf(gw, cx.ids.sessionToken);
      try {
        expect((await callOn(first, upstream.authority)).status).toBe(200);
        const [seen] = await upstream.waitForRequests(1);
        expect(seen?.header("x-test-key")).toBe(SECRET);
        expect(JSON.stringify(seen?.headers)).not.toContain(session.secret);
        expect((await callOn(persons, upstream.authority)).status).toBe(200);

        await setMachinePaused(cx, identity, true);
        await flushVaultCache(gw.origin, cx.ids.apiKey);

        // The connection opened before the pause.
        const after = await callOn(first, upstream.authority);
        expect(after.status).toBe(401);
        expect(JSON.parse(after.body)).toEqual(PAUSED);
        expect(after.headers["x-onecli-decision"]).toBe("unauthenticated");
        expect(after.headers.connection).toBe("close");
        // A new connection: the 407 of every refused token, with no word
        // about why.
        expect(
          (await connectThroughProxy(gw.origin, upstream.authority, session))
            .status,
        ).toBe(407);
        // The person's session on the same vault is untouched.
        expect((await callOn(persons, upstream.authority)).status).toBe(200);
        expect(upstream.requests()).toHaveLength(3);
        // Paused, not ended.
        const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
          where: { id: session.id },
          select: { endedAt: true },
        });
        expect(row.endedAt).toBeNull();
        // The log names the starter's kind and the identity's id, and
        // never the identity's name.
        await vi.waitFor(
          () => {
            expect(gw.logs()).toContain('"starter":"machine"');
            expect(gw.logs()).toContain(`"identity_id":"${identity}"`);
          },
          { timeout: 10_000, interval: 100 },
        );
        expect(gw.logs()).not.toContain("ci-runner");

        // Turned on: the same token, a new connection, the key.
        await setMachinePaused(cx, identity, false);
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        expect((await callOn(second, upstream.authority)).status).toBe(200);
        const sent = await upstream.waitForRequests(4);
        expect(sent[3]?.header("x-test-key")).toBe(SECRET);
      } finally {
        await Promise.all([first.close(), second.close(), persons.close()]);
      }
    },
  );

  scenario(
    "a deleted machine's session is over, and stays over when the machine's row is brought back",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 200, body: "{}" });
      await cx.seed(WORLD);
      const { identity, session } = await startedByMachine(cx);
      const gw = await cx.startGateway();
      const open = tunnelOf(gw, session.token);
      const persons = tunnelOf(gw, cx.ids.sessionToken);
      const connect = async () =>
        (await connectThroughProxy(gw.origin, upstream.authority, session))
          .status;
      try {
        expect((await callOn(open, upstream.authority)).status).toBe(200);

        await deleteMachine(cx, identity);
        await flushVaultCache(gw.origin, cx.ids.apiKey);

        // Over, not paused: an agent told "paused" would wait for nothing.
        const after = await callOn(open, upstream.authority);
        expect(after.status).toBe(401);
        expect(JSON.parse(after.body)).toMatchObject({ error: "session_over" });
        expect(await connect()).toBe(407);

        // The row brought back by hand, which the product never does: the
        // session was ended, not only hidden behind its identity.
        await cx.db.prisma.identity.update({
          where: { id: identity },
          data: { deletedAt: null },
        });
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        expect(await connect()).toBe(407);
        const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
          where: { id: session.id },
          select: { endedAt: true },
        });
        expect(row.endedAt).not.toBeNull();

        expect((await callOn(persons, upstream.authority)).status).toBe(200);
        expect(upstream.requests()).toHaveLength(2);
      } finally {
        await Promise.all([open.close(), persons.close()]);
      }
    },
  );

  scenario(
    "a device's session stops when its person leaves the organization, with nobody telling, and works again when they are back",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(WORLD);
      const person = await addPerson(cx, `${cx.ids.starter}-laptop`, "owner");
      const device = await signInDevice(cx, person, "dana-mbp");
      const session = await startedWith(cx, device.id, device.key.id);
      const gw = await cx.startGateway();
      const proxied = async (token: string) =>
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token,
          })
        ).status;
      const member = {
        organizationId_userId: { organizationId: cx.ids.org, userId: person },
      };

      expect(await proxied(session.token)).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);

      // The person is read from the identity on every request: the session
      // row names nobody.
      const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
        where: { id: session.id },
        select: { startedByUserId: true },
      });
      expect(row.startedByUserId).toBeNull();

      // By hand: the API's removal of a member also removes their
      // devices, which ends the session. Here only the membership goes,
      // so what stops the session is the gateway's own question.
      const was = await cx.db.prisma.organizationMember.delete({
        where: member,
      });
      expect(await proxied(session.token)).toBe(407);
      expect(await proxied(cx.ids.sessionToken)).toBe(200);

      await cx.db.prisma.organizationMember.create({ data: was });
      expect(await proxied(session.token)).toBe(200);
      expect(upstream.requests()).toHaveLength(3);
    },
  );

  scenario(
    "an open WebSocket of a machine's session is closed and told paused when the machine is paused",
    async (cx) => {
      const upstream = await cx.upstreamWs();
      await cx.seed(WORLD);
      const { identity, session } = await startedByMachine(cx);
      const gw = await cx.startGateway();
      const ws = await openWebSocket(gw.origin, {
        authority: upstream.authority,
        path: "/ws/v1/stream",
        token: session.token,
        caPath: gw.caPath,
      });
      expect(ws.status).toBe(101);
      await upstream.waitForUpgrades(1);
      // The socket carries bytes both ways before the pause.
      ws.send("PING\n");
      await vi.waitFor(() =>
        expect(upstream.upgrades()[0]?.received()).toContain("PING\n"),
      );
      upstream.sendToClient("PONG\n");
      expect(await ws.receive("\n")).toBe("PONG\n");

      await setMachinePaused(cx, identity, true);
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      // The close the gateway writes: FIN and the close opcode, the
      // length, 1008, then the code. Compared as bytes.
      const code = "session_paused";
      const closeFrame = Buffer.concat([
        Buffer.from([0x88, 2 + code.length, 1008 >> 8, 1008 & 0xff]),
        Buffer.from(code, "latin1"),
      ]);
      const all = await ws.ended(10_000);
      expect(all.subarray(Buffer.byteLength("PONG\n")).toString("hex")).toBe(
        closeFrame.toString("hex"),
      );
      await vi.waitFor(() =>
        expect(upstream.upgrades()[0]?.ended()).toBe(true),
      );
    },
  );
});
