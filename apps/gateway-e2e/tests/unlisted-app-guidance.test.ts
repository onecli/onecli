import { describe, expect } from "vitest";

import { startForwardProxy } from "../src/forward-proxy.js";
import { GATEWAY_APP_URL } from "../src/gateway.js";
import {
  stringFields,
  throughProxy,
  type ProxyResponse,
} from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import type { WorldSpec } from "../src/fixtures.js";

/**
 * A connected app the vault has and this session does not list, end to end
 * through the real binary: the session's call goes out with no credential,
 * fails auth upstream, and the gateway answers `not_in_session` with the
 * service's id, the command that asks for it and the session's page
 * (`manage_url`), instead of telling the agent to connect the app again.
 *
 * Hermetic: the provider hosts are reached through a local forward proxy
 * that plays the provider's 401 (the github-org-access pattern), so no
 * request leaves the machine. Every id and name is made up.
 */

/** The provider's own refusal of a request that carried no credential. */
const UNAUTHORIZED = {
  status: 401,
  headers: { "content-type": "application/json" },
  body: '{"message":"missing API key"}',
} as const;

/** Seed `world` with a session that lists nothing, then send one `url`
 * through the gateway to a provider that refuses it with 401. `authorization` is the header the
 * provider received, so a test can prove nothing was injected. */
const requestThroughProvider = async (
  cx: Cx,
  world: WorldSpec,
  url: string,
): Promise<{
  res: ProxyResponse;
  /** The answer's string fields. Absence is read on `res.json()`: a
   * field that came back as another type is not absent. */
  body: ReturnType<typeof stringFields>;
  upstreamCalls: number;
  authorization: string | undefined;
}> => {
  await cx.seed({ permitAll: true, lists: "none", ...world });
  const proxy = await startForwardProxy({ respond: () => UNAUTHORIZED });
  try {
    const gw = await cx.startGateway({
      env: {
        HTTP_PROXY: proxy.url,
        HTTPS_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1",
      },
    });
    const res = await throughProxy(gw.origin, {
      url,
      token: cx.ids.sessionToken,
      timeoutMs: 30_000,
    });
    return {
      res,
      body: stringFields(res.json()),
      upstreamCalls: proxy.requests().length,
      authorization: proxy.requests()[0]?.header("authorization"),
    };
  } finally {
    await proxy.close();
  }
};

describe("a connected app the session does not list", () => {
  scenario(
    "the vault's account is named by id, with the command that asks for it and the session's page",
    async (cx) => {
      const { res, body, upstreamCalls, authorization } =
        await requestThroughProvider(
          cx,
          { appConnections: [{ provider: "resend" }] },
          "http://api.resend.com/emails",
        );
      const connectionId = `${cx.ids.vault}-conn-0`;

      // The request really went out, with no credential: this arm only
      // rewrites the provider's refusal. It never sends the unlisted
      // account's key.
      expect(upstreamCalls).toBe(1);
      expect(authorization).toBeUndefined();
      expect(res.status).toBe(401);
      expect(res.header("x-should-retry")).toBe("false");
      expect(body.error).toBe("not_in_session");
      expect(body.provider).toBe("resend");
      expect(body.service_id).toBe(connectionId);
      expect(body.request_command).toBe(`onecli request ${connectionId}`);
      const page = new URL(body.manage_url ?? "");
      expect(`${page.origin}${page.pathname}`).toBe(
        `${GATEWAY_APP_URL}/v/${cx.ids.vault}`,
      );
      expect(Object.fromEntries(page.searchParams.entries())).toEqual({
        session: cx.ids.session,
      });
      expect(res.json()).not.toHaveProperty("connect_url");
      expect(body.message).toContain(
        "but this agent session does not include it.",
      );
      // The account is named by its id and by nothing else: never its
      // label.
      expect(JSON.stringify(body)).not.toContain("resend-0");
    },
  );

  scenario(
    "a listed account the vault set no permission for is named, with its own page",
    async (cx) => {
      // Listed, and no permission row: `permitAll` is off for this one.
      const { res, body, upstreamCalls, authorization } =
        await requestThroughProvider(
          cx,
          {
            permitAll: false,
            lists: "all",
            appConnections: [{ provider: "resend" }],
          },
          "http://api.resend.com/emails",
        );
      const connectionId = `${cx.ids.vault}-conn-0`;

      expect(upstreamCalls).toBe(1);
      expect(authorization).toBeUndefined();
      expect(res.status).toBe(401);
      expect(body.error).toBe("permission_not_set");
      expect(body.provider).toBe("resend");
      expect(body.service_id).toBe(connectionId);
      const page = new URL(body.manage_url ?? "");
      expect(page.pathname).toBe(`/v/${cx.ids.vault}`);
      expect(Object.fromEntries(page.searchParams.entries())).toEqual({
        service: connectionId,
      });
      // Nothing to ask for and nothing to add: the vault has it and the
      // session lists it.
      expect(res.json()).not.toHaveProperty("request_command");
      expect(res.json()).not.toHaveProperty("connect_url");
      expect(body.message).toBe(
        `Resend is in this agent session, but what agents may do with it is not set. Ask your person to set it: ${body.manage_url ?? ""}`,
      );
      expect(JSON.stringify(body)).not.toContain("resend-0");
    },
  );

  scenario(
    "an account waiting on a reconnect cannot be asked for, so the agent is told the vault has nothing",
    async (cx) => {
      const { res, body } = await requestThroughProvider(
        cx,
        { appConnections: [{ provider: "resend", reauthRequired: true }] },
        "http://api.resend.com/emails",
      );

      expect(body.error).toBe("no_service");
      expect(res.json()).not.toHaveProperty("manage_url");
      expect(res.json()).not.toHaveProperty("service_id");
      const link = new URL(body.connect_url ?? "");
      expect(link.pathname).toBe(`/v/${cx.ids.vault}`);
      expect(link.searchParams.get("add")).toBe("resend");
      expect(body.request_command).toBe("onecli request resend");
    },
  );

  scenario(
    "a Calendar account never answers for a Gmail request on the shared Google host",
    async (cx) => {
      // MUTATION-PROOF: match the unlisted account by host instead of by
      // host AND path, and this reads as "ask for Calendar" for Gmail.
      const { res, body } = await requestThroughProvider(
        cx,
        { appConnections: [{ provider: "google-calendar" }] },
        "http://www.googleapis.com/gmail/v1/users/me/messages",
      );

      expect(body.error).toBe("no_service");
      expect(res.json()).not.toHaveProperty("service_id");
      const link = new URL(body.connect_url ?? "");
      expect(link.searchParams.get("add")).toBe("gmail");
    },
  );
});
