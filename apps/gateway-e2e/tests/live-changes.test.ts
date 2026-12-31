import { describe, expect, onTestFinished, vi } from "vitest";

import { DOOR_SECRET, SIGNED_IN_PERSON, startApiApp } from "../src/api.js";
import type { GatewayHandle } from "../src/gateway.js";
import {
  ASKS_FOR_STUB,
  WITH_DOORS,
  decide,
  expectPending,
  send,
  type AgentCall,
  type Route,
} from "../src/kept.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * Live request updates, end to end: the real gateway writes a request to
 * the log and signals its vault, the real API hears the signal on the same
 * database, and a person's open stream (`GET /v2/changes`) names the vault.
 *
 * Nothing is sent by hand here. The only `NOTIFY` is the gateway's own, so
 * this pins the two sides to one channel and one message shape.
 *
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-live-changes-value";
const INTERNAL_SECRET = "e2e-live-changes-door";

const WORLD = {
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

interface Notice {
  event: string;
  data: unknown;
}

/** The events of an open stream, one at a time. Keep-alive lines are skipped. */
const eventsOf = (body: ReadableStream<Uint8Array>) => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let unread = "";
  return {
    next: async (): Promise<Notice> => {
      for (;;) {
        const end = unread.indexOf("\n\n");
        if (end >= 0) {
          const block = unread.slice(0, end);
          unread = unread.slice(end + 2);
          if (block.startsWith(":")) continue;
          const data: unknown = JSON.parse(
            /^data: (.*)$/m.exec(block)?.[1] ?? "null",
          );
          return { event: /^event: (.*)$/m.exec(block)?.[1] ?? "", data };
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("the stream ended");
        unread += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
};

/** A person's open stream on the scenario's organization, past the two
 * resyncs every stream starts with. */
const openStream = async (
  cx: Cx,
  gw: GatewayHandle,
  internalSecret: string,
) => {
  const { app, restore } = await startApiApp(cx, gw, { internalSecret });
  // In the module graph the app was just loaded in.
  const { ownChangeListener } =
    await import("@onecli/api/testing/own-change-listener");
  const closeListener = await ownChangeListener();

  const res = await app.request("/v2/changes", {
    headers: {
      authorization: SIGNED_IN_PERSON,
      "x-organization-id": cx.ids.org,
    },
  });
  expect(res.status).toBe(200);
  if (!res.body) throw new Error("the stream has no body");
  const stream = eventsOf(res.body);
  onTestFinished(async () => {
    await stream.close();
    // Before the scenario drops its database: the listener holds a
    // connection to it.
    await closeListener();
    await restore();
  });

  // The first event of every stream.
  expect(await stream.next()).toEqual({ event: "resync", data: {} });
  // A signal sent before `LISTEN` is in force is lost, by design. The
  // API says when it listens with one more resync.
  expect(await stream.next()).toEqual({ event: "resync", data: {} });
  return stream;
};

describe("live request updates", () => {
  scenario(
    "a request through the gateway is named on a person's open stream",
    async (cx) => {
      const upstream = await cx.upstream();
      // The key is not used: its seed makes the signed-in person, an owner.
      await cx.seed({ ...WORLD, withApiKey: true });
      const gw = await cx.startGateway({
        env: { GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET },
      });
      const stream = await openStream(cx, gw, INTERNAL_SECRET);

      const answered = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(answered.status).toBe(200);

      expect(await stream.next()).toEqual({
        event: "activity",
        data: { vaultIds: [cx.ids.vault] },
      });
      // The row the notice speaks of is there to read.
      expect(
        await cx.db.prisma.requestLog.count({
          where: { workspaceId: cx.ids.vault },
        }),
      ).toBe(1);
    },
  );

  scenario(
    "a kept call's card and its outcome are each named on a person's open stream",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...WORLD, withApiKey: true, rules: [ASKS_FOR_STUB] });
      const gw = await cx.startGateway(WITH_DOORS);
      const stream = await openStream(cx, gw, DOOR_SECRET);
      const named = { event: "activity", data: { vaultIds: [cx.ids.vault] } };
      const route: Route = {
        gw,
        authority: upstream.authority,
        token: cx.ids.sessionToken,
        door: "proxy",
      };
      const call: AgentCall = { method: "POST", path: "/v1/send", body: "{}" };
      const rows = () =>
        cx.db.prisma.requestLog.findMany({
          where: { workspaceId: cx.ids.vault },
          select: { status: true },
        });

      // The card: its row is written when the call is kept.
      const { approvalId } = expectPending(await send(route, call), {
        vault: cx.ids.vault,
        session: cx.ids.session,
      });
      expect(await stream.next()).toEqual(named);
      expect(await rows()).toHaveLength(1);

      // The outcome: the same row, updated once the service answered.
      await decide(
        gw.origin,
        approvalId,
        { workspaceId: cx.ids.vault, userId: cx.ids.user },
        "approve",
      );
      expect(await stream.next()).toEqual(named);
      await upstream.waitForRequests(1);
      await vi.waitFor(async () =>
        expect(await rows()).toEqual([{ status: 200 }]),
      );
    },
  );
});
