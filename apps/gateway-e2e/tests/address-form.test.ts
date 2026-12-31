import { readFileSync, rmSync } from "node:fs";
import { Agent, request } from "undici";
import { afterAll, beforeAll, describe, expect } from "vitest";

import { PEPPER } from "../src/session.js";
import { e2eConfig } from "../src/env.js";
import { GATEWAY_APP_URL } from "../src/gateway.js";
import { freePort } from "../src/ports.js";
import { plainProxyGet, rawExchange } from "../src/proxy-protocol.js";
import { makePublicPair, tlsEnv, type PublicPair } from "../src/public-cert.js";
import { scenario } from "../src/scenario.js";

/**
 * The address form: `/r/<host>/<path>` on the gateway's own port, with the
 * session's token as `Authorization: Bearer oc_agent_…`. The same rules
 * as the proxy, then the answer's links rewritten and its cookies dropped.
 *
 * The harness upstream records every header it receives, so a credential
 * that leaked would show there.
 */

const SECRET = "sk-e2e-address-form";

interface Answer {
  readonly status: number;
  header(name: string): string | undefined;
  headerAll(name: string): string[];
  readonly body: string;
}

/** One address-form request, the answer as it arrived. */
const call = async (
  origin: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Answer> => {
  const res = await request(`${origin}${path}`, { headers });
  const body = await res.body.text();
  const raw = res.headers;
  const all = (name: string): string[] => {
    const v = raw[name.toLowerCase()];
    if (v === undefined) return [];
    return Array.isArray(v) ? v : [v];
  };
  return {
    status: res.statusCode,
    header: (name) => all(name)[0],
    headerAll: all,
    body,
  };
};

const bearer = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
});

describe("the address form", () => {
  scenario(
    "injects the service's credential, and the agent's own never reaches the upstream",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/models?limit=2`,
        {
          ...bearer(token),
          "x-forwarded-for": "203.0.113.9",
          "proxy-authorization": "Basic eDp5",
        },
      );
      expect(res.status).toBe(200);
      expect(res.header("x-onecli-decision")).toBeUndefined();

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.url).toBe("/v1/models?limit=2");
      expect(seen?.header("x-test-key")).toBe(SECRET);
      expect(seen?.header("authorization")).toBeUndefined();
      expect(seen?.header("proxy-authorization")).toBeUndefined();
      expect(seen?.header("x-forwarded-for")).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(token);
    },
  );

  // The address form takes the agent's `authorization` off first, since it
  // carried the session's token. An Anthropic OAuth token still goes on as a
  // bearer with its beta flag, and the agent's `x-api-key` placeholder goes:
  // an address-form client cannot know the vault holds a token.
  scenario(
    "injects an Anthropic OAuth token, though the agent's authorization was taken off",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            type: "anthropic",
            hostPattern: "127.0.0.1",
            value: "sk-ant-oat-e2e-address-form",
          },
        ],
      });
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/messages`,
        {
          ...bearer(token),
          "x-api-key": "placeholder",
          "anthropic-beta": "claude-code-20250219",
        },
      );
      expect(res.status).toBe(200);

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("authorization")).toBe(
        "Bearer sk-ant-oat-e2e-address-form",
      );
      expect(seen?.header("anthropic-beta")).toBe(
        "claude-code-20250219,oauth-2025-04-20",
      );
      expect(seen?.header("x-api-key")).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(token);
    },
  );

  scenario(
    "injects an Anthropic API key as x-api-key, with no authorization",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            type: "anthropic",
            hostPattern: "127.0.0.1",
            value: "sk-ant-api03-e2e-address-form",
          },
        ],
      });
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/messages`,
        bearer(token),
      );
      expect(res.status).toBe(200);

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-api-key")).toBe("sk-ant-api03-e2e-address-form");
      expect(seen?.header("authorization")).toBeUndefined();
      expect(seen?.header("anthropic-beta")).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(token);
    },
  );

  scenario(
    "Location and Link go through the gateway, and Set-Cookie is dropped",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;
      upstream.respond({
        status: 302,
        headers: {
          location: "https://cdn.example.net/file?x=1",
          link: `<https://${upstream.authority}/items?page=2>; rel="next"`,
          "set-cookie": "session=abc; Domain=gw.example; Path=/",
        },
        body: "see https://cdn.example.net/file",
      });

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/old`,
        bearer(token),
      );
      expect(res.status).toBe(302);
      expect(res.header("location")).toBe(
        `${gw.origin}/r/cdn.example.net/file?x=1`,
      );
      expect(res.header("link")).toBe(
        `<${gw.origin}/r/${upstream.authority}/items?page=2>; rel="next"`,
      );
      expect(res.headerAll("set-cookie")).toEqual([]);
      // Bodies are not rewritten.
      expect(res.body).toBe("see https://cdn.example.net/file");
    },
  );

  scenario(
    "no credential, a token of an unknown prefix, a proxy credential or a bad one: the same 401",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const gw = await cx.startGateway({ env: PEPPER });
      const path = `/r/${upstream.authority}/v1/models`;

      const answers = await Promise.all([
        call(gw.origin, path),
        call(gw.origin, path, bearer(`tok_${cx.ids.nonce}`)),
        call(gw.origin, path, bearer("oc_agent_nosuchid_00000000000000000000")),
        call(gw.origin, path, bearer("oc_key_somebody_0000000000000000")),
        call(gw.origin, path, {
          "proxy-authorization": `Basic ${Buffer.from(`x:${cx.ids.sessionToken}`).toString("base64")}`,
        }),
      ]);
      const first = answers[0];
      for (const res of answers) {
        expect(res.status).toBe(401);
        expect(res.header("x-onecli-decision")).toBe("unauthenticated");
        expect(res.header("www-authenticate")).toContain("Bearer");
        expect(res.body).toBe(first?.body);
      }
      // Slack's refusals come with a 200, and this one stays a 401: `onecli`
      // starts another session on it.
      const slack = await call(
        gw.origin,
        "/r/slack.com/api/chat.postMessage",
        bearer("oc_agent_nosuchid_00000000000000000000"),
      );
      expect(slack.status).toBe(401);
      expect(slack.header("www-authenticate")).toContain("Bearer");
      expect(JSON.parse(slack.body)).toMatchObject({
        ok: false,
        error: "unauthenticated",
      });
      // One answer for every kind in a service's own format too, so its
      // client can read what to do.
      const stripe = await Promise.all(
        [
          {},
          bearer(`tok_${cx.ids.nonce}`),
          bearer("oc_agent_nosuchid_00000000000000000000"),
        ].map((headers) =>
          call(gw.origin, "/r/api.stripe.com/v1/customers", headers),
        ),
      );
      for (const res of stripe) {
        expect(res.status).toBe(401);
        expect(res.header("www-authenticate")).toContain("Bearer");
        expect(res.body).toBe(stripe[0]?.body);
        expect(JSON.parse(res.body)).toMatchObject({
          error: { message: expect.stringContaining("onecli status") },
          onecli: { error: "unauthenticated" },
        });
      }
      // The one answer tells an agent with no working token where to go.
      expect(first?.body).toContain("onecli status");
      expect(first?.body).toContain("https://onecli.sh/docs/for-agents.md");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a host the agent has no service for is refused, and nothing is sent",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/models`,
        bearer(token),
      );
      expect(res.status).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      expect(res.body).toContain("no_service");
      // The link names the session that asked, as the proxy's answer does.
      expect(res.body).toContain(`&session=${cx.ids.session}`);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a key the session was not given is refused as not_in_session, with the session's page",
    async (cx) => {
      // The vault has a key for the host and allows it. This session does
      // not list it (a person left it out). Not no_service: its link would
      // add a second key for a host the vault already serves.
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        lists: "none",
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway({ env: PEPPER });

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/models?limit=2`,
        bearer(cx.ids.sessionToken),
      );
      expect(res.status).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      expect(res.header("x-should-retry")).toBe("false");
      expect(JSON.parse(res.body)).toMatchObject({
        error: "not_in_session",
        service_id: `${cx.ids.vault}-sec-0`,
        url: `${GATEWAY_APP_URL}/v/${cx.ids.vault}?session=${cx.ids.session}`,
      });
      expect(res.body).not.toContain(SECRET);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a key no permission is set for is refused as permission_not_set, with the key's page",
    async (cx) => {
      // The session lists the key (the default), and the vault says nothing
      // of what sessions may do with it: the fix is on the key's page.
      const upstream = await cx.upstreamTls();
      await cx.seed({
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      const gw = await cx.startGateway({ env: PEPPER });

      const res = await call(
        gw.origin,
        `/r/${upstream.authority}/v1/models`,
        bearer(cx.ids.sessionToken),
      );
      expect(res.status).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      expect(JSON.parse(res.body)).toMatchObject({
        error: "permission_not_set",
        service_id: secretId,
        url: `${GATEWAY_APP_URL}/v/${cx.ids.vault}?service=${secretId}`,
      });
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a host that is not plain gets 400, and nothing is dialed",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const gw = await cx.startGateway({ env: PEPPER });
      const token = cx.ids.sessionToken;

      for (const path of [
        "/r/",
        `/r/user@${upstream.authority}/v1`,
        "/r/127.0.0.1:notaport/v1",
        "/r/api%2eexample.com/v1",
      ]) {
        const res = await call(gw.origin, path, bearer(token));
        expect(res.status, path).toBe(400);
        expect(res.header("x-onecli-decision"), path).toBe(
          "destination_refused",
        );
      }
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "127.0.0.1 and a name that resolves to it are refused by the destination guard",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
          { hostPattern: "localhost", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway({
        env: { ...PEPPER, GATEWAY_ALLOW_PRIVATE_DESTINATIONS: "" },
      });
      const token = cx.ids.sessionToken;

      for (const host of [
        `127.0.0.1:${String(upstream.port)}`,
        `localhost:${String(upstream.port)}`,
      ]) {
        const res = await call(
          gw.origin,
          `/r/${host}/v1/models`,
          bearer(token),
        );
        expect(res.status, host).toBe(403);
        expect(res.header("x-onecli-decision"), host).toBe(
          "destination_refused",
        );
      }
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

describe("the address form and the plain port", () => {
  let pair: PublicPair;
  beforeAll(() => {
    if (e2eConfig() === null) return;
    pair = makePublicPair();
  });
  afterAll(() => {
    if (pair !== undefined) rmSync(pair.dir, { recursive: true, force: true });
  });

  scenario(
    "with a public pair set: refused over plain with use_tls, served over TLS",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway({ env: { ...PEPPER, ...tlsEnv(pair) } });
      const token = cx.ids.sessionToken;
      const path = `/r/${upstream.authority}/v1/models`;

      // Plain: the credential already crossed in clear; it is refused.
      const plain = await call(gw.origin, path, bearer(token));
      expect(plain.status).toBe(401);
      expect(plain.header("x-onecli-decision")).toBe("unauthenticated");
      expect(plain.body).toContain("use_tls");
      const stripe = await call(
        gw.origin,
        "/r/api.stripe.com/v1/customers",
        bearer(token),
      );
      expect(stripe.status).toBe(401);
      expect(JSON.parse(stripe.body)).toMatchObject({
        error: { message: expect.stringContaining("https://") },
        onecli: { error: "use_tls" },
      });
      // X-Forwarded-Proto from the client changes nothing.
      const forged = await call(gw.origin, path, {
        ...bearer(token),
        "x-forwarded-proto": "https",
      });
      expect(forged.status).toBe(401);
      expect(upstream.requests()).toHaveLength(0);

      // TLS on the same port: served.
      const dispatcher = new Agent({
        connect: {
          ca: readFileSync(pair.caPath, "utf8"),
          servername: pair.name,
        },
      });
      const res = await request(`https://127.0.0.1:${String(gw.port)}${path}`, {
        headers: bearer(token),
        dispatcher,
      });
      await res.body.text();
      expect(res.statusCode).toBe(200);
      await dispatcher.close();
      await upstream.waitForRequests(1);
    },
  );
});

describe("the forwarded port", () => {
  let pair: PublicPair;
  beforeAll(() => {
    if (e2eConfig() === null) return;
    pair = makePublicPair();
  });
  afterAll(() => {
    if (pair !== undefined) rmSync(pair.dir, { recursive: true, force: true });
  });

  scenario(
    "X-Forwarded-Proto https is the TLS hop there, and the same header on the main port is the client's own",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const fwd = await freePort();
      const gw = await cx.startGateway({
        env: {
          ...PEPPER,
          ...tlsEnv(pair),
          GATEWAY_FORWARDED_PORT: String(fwd),
        },
      });
      const token = cx.ids.sessionToken;
      const path = `/r/${upstream.authority}/v1/models`;
      const balancer = {
        ...bearer(token),
        "x-forwarded-proto": "https",
        "x-forwarded-for": "198.51.100.7",
      };

      // The forwarded port: the balancer ended TLS, so served.
      const served = await call(
        `http://127.0.0.1:${String(fwd)}`,
        path,
        balancer,
      );
      expect(served.status).toBe(200);
      await upstream.waitForRequests(1);
      // The last value says http: refused.
      const lastHttp = await call(`http://127.0.0.1:${String(fwd)}`, path, {
        ...balancer,
        "x-forwarded-proto": "https, http",
      });
      expect(lastHttp.status).toBe(401);
      expect(lastHttp.body).toContain("use_tls");

      // The spoof: the same headers on the main port change nothing.
      const spoof = await call(gw.origin, path, balancer);
      expect(spoof.status).toBe(401);
      expect(spoof.body).toContain("use_tls");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the throttle counts the balancer's last X-Forwarded-For entry there, and the main port ignores it",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed();
      const fwd = await freePort();
      const gw = await cx.startGateway({
        env: { ...PEPPER, GATEWAY_FORWARDED_PORT: String(fwd) },
      });
      const origin = `http://127.0.0.1:${String(fwd)}`;
      const path = `/r/${upstream.authority}/v1/models`;
      // The client writes its own first entry each time; the balancer's
      // last one is the same address. 20 refusals of a token that is not a
      // session's block it (no token at all is never counted).
      const guess = { authorization: "Bearer not-a-session-token" };
      for (let i = 0; i < 20; i++) {
        const res = await call(origin, path, {
          ...guess,
          "x-forwarded-for": `10.9.9.${String(i)}, 198.51.100.44`,
        });
        expect(res.status).toBe(401);
      }
      const blocked = await call(origin, path, {
        "x-forwarded-for": "10.9.9.99, 198.51.100.44",
      });
      expect(blocked.status).toBe(429);
      // Another last entry is not blocked.
      const other = await call(origin, path, {
        "x-forwarded-for": "198.51.100.44, 198.51.100.45",
      });
      expect(other.status).toBe(401);
      // The main port: the socket's peer, never blocked by the header.
      const main = await call(gw.origin, path, {
        "x-forwarded-for": "198.51.100.44",
      });
      expect(main.status).toBe(401);
    },
  );

  scenario(
    "CONNECT and an absolute-form proxy request answer 400 there; healthz is served",
    async (cx) => {
      await cx.seed();
      const fwd = await freePort();
      await cx.startGateway({ env: { GATEWAY_FORWARDED_PORT: String(fwd) } });
      const connect = await rawExchange(
        fwd,
        Buffer.from(
          "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nConnection: close\r\n\r\n",
        ),
      );
      expect(connect.reply).toMatch(/^HTTP\/1\.1 400/);
      expect(connect.reply).toContain("proxy_not_served");
      const absolute = await rawExchange(
        fwd,
        plainProxyGet("http://example.com/", "oc_agent_x"),
      );
      expect(absolute.reply).toMatch(/^HTTP\/1\.1 400/);
      expect(absolute.reply).toContain("proxy_not_served");
      const health = await call(`http://127.0.0.1:${String(fwd)}`, "/healthz");
      expect(health.status).toBe(200);
    },
  );

  scenario("a forwarded port that is not a port stops the boot", async (cx) => {
    await cx.seed();
    await expect(
      cx.startGateway({ env: { GATEWAY_FORWARDED_PORT: "http" } }),
    ).rejects.toThrow(/GATEWAY_FORWARDED_PORT must be a port number/);
  });
});
