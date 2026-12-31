import { cryptoService } from "@onecli/api/lib/crypto";
import { describe, expect, vi } from "vitest";

import { flushVaultCache } from "../src/control.js";
import type { WorldSpec } from "../src/fixtures.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import {
  WITH_DOORS,
  commandsWaiting,
  decide,
  expectPending,
  runId,
  runWords,
  send,
  waitingFor,
  type AgentCall,
  type Route,
} from "../src/kept.js";
import { connectionOwner, secretOwner } from "../src/owners.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * What a person approved, and the answers kept for a session, hold for the
 * credential they were for. So does an approval of a call that waits on its
 * connection, which holds the credential it began with.
 *
 * A person who reconnects an app, or gives a key a new value, keeps the
 * service and its id, and may have put another account behind it. A call
 * approved for the first account never goes out as the second, and the
 * second is never told what the first was answered. A token refresh is the
 * same sign-in, and changes nothing.
 *
 * The provider is a real host (`api.github.com`) reached through a recording
 * forward proxy, so nothing leaves the machine. It answers with the
 * credential it was sent, which says whose answer each one is.
 */
const HOST = "api.github.com";

const FIRST = "e2e-first-account";
const SECOND = "e2e-second-account";
const REFRESHED = "e2e-first-account-refreshed";

const WRITE: AgentCall = {
  method: "POST",
  path: "/user/repos",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "web" }),
};
/** The same, waiting on its connection, as a chat app's call does. */
const HELD: AgentCall = {
  ...WRITE,
  headers: { ...WRITE.headers, "x-onecli-keep": "false" },
};
const READ: AgentCall = { method: "GET", path: "/user/repos?page=2" };

const COMMAND = "gh repo create web";

/** Who stores a credential: a person moves its version, a refresh does not. */
type By = "person" | "refresh";
const versionMove = (by: By) =>
  by === "person" ? { increment: 1 } : undefined;

interface Service {
  readonly name: string;
  /** What a person did to it. */
  readonly replaced: string;
  readonly world: Pick<WorldSpec, "appConnections" | "secrets">;
  /** Put `token` behind it, as the API or the gateway stores it. */
  readonly store: (cx: Cx, token: string, by: By) => Promise<void>;
}

const APP: Service = {
  name: "an app",
  replaced: "reconnected to another account",
  world: {
    appConnections: [
      { provider: "github", credentials: { access_token: FIRST } },
    ],
  },
  store: async (cx, token, by) => {
    const id = `${cx.ids.vault}-conn-0`;
    await cx.db.prisma.appConnection.update({
      where: { id },
      data: {
        credentials: await cryptoService.encrypt(
          JSON.stringify({ access_token: token }),
          connectionOwner(cx.ids.org, id),
        ),
        accountVersion: versionMove(by),
      },
    });
  },
};

const KEY: Service = {
  name: "a key",
  replaced: "given another account's value",
  world: {
    secrets: [
      {
        hostPattern: HOST,
        headerName: "authorization",
        value: `Bearer ${FIRST}`,
      },
    ],
  },
  store: async (cx, token, by) => {
    const id = `${cx.ids.vault}-sec-0`;
    await cx.db.prisma.secret.update({
      where: { id },
      data: {
        encryptedValue: await cryptoService.encrypt(
          `Bearer ${token}`,
          secretOwner(cx.ids.org, id),
        ),
        currentVersion: versionMove(by),
      },
    });
  },
};

type Answer = ReturnType<typeof send>;

/** Run `scene` with a session whose every call to the provider asks. */
const atProvider = async (
  cx: Cx,
  service: Service,
  scene: (at: {
    route: Route;
    /** The agent's `n`th run of one command. */
    run: (n: number) => Route;
    /** Send, and expect the call to wait for a person. */
    asks: (call: AgentCall, route?: Route) => Promise<string>;
    /** Send, and expect the call to wait for a person on its connection. */
    holds: (call: AgentCall) => Promise<{ id: string; answer: Answer }>;
    approve: (id: string, how?: "approve_command") => Promise<void>;
    /** Store another credential, then flush as the API does. */
    change: (token: string, by: By) => Promise<void>;
    /** The account each call the provider saw came from. */
    seen: () => string[];
    origin: string;
    actor: { workspaceId: string; userId: string };
  }) => Promise<void>,
): Promise<void> => {
  const proxy = await startForwardProxy({
    respond: (request) => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: request.header("authorization") }),
    }),
  });
  try {
    await cx.seed({
      withApiKey: true,
      permitAll: true,
      rules: [
        {
          name: "needs-approval",
          action: "allow",
          requireApproval: true,
          targets: [{ hostPattern: HOST }],
        },
      ],
      ...service.world,
    });
    const gw = await cx.startGateway({
      env: {
        ...WITH_DOORS.env,
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1",
      },
    });
    const route: Route = {
      gw,
      authority: HOST,
      token: cx.ids.sessionToken,
      door: "proxy",
    };
    const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
    const of = { vault: cx.ids.vault, session: cx.ids.session };
    await scene({
      route,
      run: (n) => ({ ...route, user: runWords(runId(n), COMMAND) }),
      asks: async (call, by = route) =>
        expectPending(await send(by, call), of).approvalId,
      holds: async (call) => {
        const answer = send(route, call);
        // Read by the scene: never an unhandled rejection before that.
        answer.catch(() => undefined);
        const [waiting] = await vi.waitFor(
          async () => {
            const rows = await waitingFor(gw.origin, actor);
            expect(rows).toHaveLength(1);
            return rows;
          },
          { timeout: 15_000, interval: 100 },
        );
        if (!waiting) throw new Error("no call waits");
        return { id: waiting.id, answer };
      },
      approve: async (id, how) => {
        const res = await decide(gw.origin, id, actor, how ?? "approve");
        expect(res.status, res.text).toBe(200);
      },
      change: async (token, by) => {
        await service.store(cx, token, by);
        await flushVaultCache(gw.origin, cx.ids.apiKey);
      },
      seen: () =>
        proxy
          .requests()
          .map((sent) =>
            (sent.header("authorization") ?? "none").replace("Bearer ", ""),
          ),
      origin: gw.origin,
      actor,
    });
  } finally {
    await proxy.close();
  }
};

for (const service of [APP, KEY]) {
  describe(`${service.name} ${service.replaced}`, () => {
    scenario(
      "a call approved for the first is not sent, and is approved again for the second",
      (cx) =>
        atProvider(cx, service, async (at) => {
          const first = await at.asks(WRITE);
          await at.change(SECOND, "person");
          await at.approve(first);

          const refused = await send(at.route, WRITE);
          expect(refused.status, refused.body).toBe(403);
          expect(refused.json()).toMatchObject({
            error: "approval_no_longer_valid",
            approval_id: first,
          });
          expect(at.seen()).toEqual([]);

          const second = await at.asks(WRITE);
          expect(second).not.toBe(first);
          await at.approve(second);
          const answered = await send(at.route, WRITE);
          expect(answered.json()).toEqual({ account: `Bearer ${SECOND}` });
          expect(at.seen()).toEqual([SECOND]);
        }),
    );

    scenario(
      "a call that waits on its connection is not sent once approved",
      (cx) =>
        atProvider(cx, service, async (at) => {
          const { id, answer } = await at.holds(HELD);
          await at.change(SECOND, "person");
          await at.approve(id);

          const refused = await answer;
          expect(refused.status, refused.body).toBe(403);
          expect(refused.json()).toMatchObject({
            error: "approval_no_longer_valid",
            approval_id: id,
          });
          expect(at.seen()).toEqual([]);

          // Sent anew it asks again, and goes out as the second.
          const again = await at.holds(HELD);
          expect(again.id).not.toBe(id);
          await at.approve(again.id);
          expect((await again.answer).json()).toEqual({
            account: `Bearer ${SECOND}`,
          });
          expect(at.seen()).toEqual([SECOND]);
        }),
    );

    scenario(
      "a read answered for the first is a new call for the second",
      (cx) =>
        atProvider(cx, service, async (at) => {
          await at.approve(await at.asks(READ));
          const theirs = await send(at.route, READ);
          expect(theirs.json()).toEqual({ account: `Bearer ${FIRST}` });

          await at.change(SECOND, "person");
          await at.approve(await at.asks(READ));
          const mine = await send(at.route, READ);
          expect(mine.json()).toEqual({ account: `Bearer ${SECOND}` });
          expect(at.seen()).toEqual([FIRST, SECOND]);
        }),
    );

    scenario("a command approved for the first asks for the second", (cx) =>
      atProvider(cx, service, async (at) => {
        await at.approve(await at.asks(WRITE, at.run(1)), "approve_command");
        await at.change(SECOND, "person");

        const asked = await at.asks(WRITE, at.run(2));
        expect(await commandsWaiting(at.origin, at.actor)).toEqual({
          [asked]: COMMAND,
        });
        expect(at.seen()).toEqual([]);
      }),
    );
  });

  describe(`${service.name} whose token was refreshed`, () => {
    scenario(
      "a call approved before goes out with the new token, and its answer is still its own",
      (cx) =>
        atProvider(cx, service, async (at) => {
          const id = await at.asks(READ);
          await at.change(REFRESHED, "refresh");
          await at.approve(id);

          // Read twice: the second time from the kept answer.
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await send(at.route, READ);
            expect(res.json()).toEqual({ account: `Bearer ${REFRESHED}` });
            expect(res.header("x-onecli-approval-id")).toBe(id);
          }
          expect(await waitingFor(at.origin, at.actor)).toEqual([]);
          expect(at.seen()).toEqual([REFRESHED]);
        }),
    );

    scenario(
      "a call that waits on its connection is sent once approved",
      (cx) =>
        atProvider(cx, service, async (at) => {
          const { id, answer } = await at.holds(HELD);
          await at.change(REFRESHED, "refresh");
          await at.approve(id);

          // It goes out with the token it began to wait with.
          expect((await answer).json()).toEqual({ account: `Bearer ${FIRST}` });
          expect(at.seen()).toEqual([FIRST]);
        }),
    );

    scenario("a command approved before runs with the new token", (cx) =>
      atProvider(cx, service, async (at) => {
        await at.approve(await at.asks(WRITE, at.run(1)), "approve_command");
        await at.change(REFRESHED, "refresh");

        const sent = await send(at.run(2), WRITE);
        expect(sent.json()).toEqual({ account: `Bearer ${REFRESHED}` });
        expect(at.seen()).toEqual([REFRESHED]);
      }),
    );
  });
}
