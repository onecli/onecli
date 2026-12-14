import { describe, expect } from "vitest";

import { startForwardProxy } from "../src/forward-proxy.js";
import { GATEWAY_APP_URL } from "../src/gateway.js";
import { streamThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * What the gateway does with a response it is merely passing through.
 *
 * These are the behaviors a restructure is most likely to break silently: they
 * are not policy decisions with loud failure modes, they are the quiet
 * obligations of being a proxy, and every one of them is invisible to a test
 * that only checks a status code.
 */
describe("response passthrough", () => {
  scenario("does not follow redirects", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({
      status: 302,
      headers: {
        location: "https://example.invalid/elsewhere",
        "x-marker": "kept",
      },
      body: "",
    });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/start"),
      token: cx.ids.sessionToken,
    });

    // The agent decides whether to follow. A gateway that followed would strip
    // the agent's ability to see the hop at all — and would re-inject the
    // credential at a destination policy never evaluated.
    expect(res.status).toBe(302);
    expect(res.header("location")).toBe("https://example.invalid/elsewhere");
    expect(res.header("x-marker")).toBe("kept");
    expect(upstream.requests()).toHaveLength(1);
  });

  scenario("strips hop-by-hop headers from the response", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({
      status: 200,
      headers: {
        connection: "close",
        "keep-alive": "timeout=5",
        "x-passthrough": "kept",
      },
      body: "{}",
    });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    // Hop-by-hop headers describe the upstream connection, not this one.
    // Forwarding them corrupts the client's view of its own socket.
    expect(res.header("keep-alive")).toBeUndefined();
    expect(res.header("x-passthrough")).toBe("kept");
  });

  // RFC 9110 7.6.1: a header the Connection header names is hop-by-hop for
  // that message, like the fixed list. A client can name any header there,
  // so the gateway has to read the list rather than rely on its own.
  scenario("drops a request header the Connection header names", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({ status: 200, body: "{}" });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      headers: {
        connection: "x-secret-hop",
        "x-secret-hop": "hop-only",
        "x-passthrough": "kept",
      },
    });

    expect(res.status).toBe(200);
    const [seen] = upstream.requests();
    expect(seen?.headers["x-secret-hop"]).toBeUndefined();
    expect(seen?.headers["x-passthrough"]).toBe("kept");
  });

  scenario(
    "drops a response header the Connection header names",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({
        status: 200,
        headers: {
          connection: "x-secret-hop",
          "x-secret-hop": "hop-only",
          "x-passthrough": "kept",
        },
        body: "{}",
      });
      await cx.seed();
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(200);
      expect(res.header("x-secret-hop")).toBeUndefined();
      expect(res.header("x-passthrough")).toBe("kept");
    },
  );

  scenario("streams a chunked response without buffering it", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respondStream({
      status: 200,
      chunks: ["data: one\n\n", "data: two\n\n", "data: three\n\n"],
      gapMs: 150,
    });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await streamThroughProxy(gw.origin, {
      url: upstream.url("/v1/messages"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.body).toBe("data: one\n\ndata: two\n\ndata: three\n\n");
    // A gateway that collected the whole body before replying would deliver
    // identical bytes and pass every check above, so the streaming itself has
    // to be observed directly.
    expect(res.chunks.length).toBeGreaterThan(1);
    // This is the load-bearing assertion, not the chunk count: with the stub's
    // gap set to 0 the count still exceeds 1 (TCP segments the write anyway),
    // but the elapsed time collapses from ~300ms to ~2ms. Only the clock can
    // tell "forwarded as it arrived" from "buffered and then written".
    const last = res.chunks.at(-1);
    expect(last?.atMs).toBeGreaterThan(100);
  });
});

/**
 * When an upstream rejects a request the gateway did NOT credential, it
 * replaces the bare 401/403 with guidance the agent can act on
 * (`forward.rs`). Nothing else in the suite covers this surface, and it
 * is the gateway's most agent-visible behavior after policy.
 */
describe("credential guidance", () => {
  scenario("rewrites an uncredentialed 401 into guidance", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({ status: 401, body: '{"error":"missing api key"}' });
    // No secret for this host, so nothing is injected and the gateway knows the
    // rejection is about a credential it could have supplied.
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models?limit=5"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(401);
    expect(res.header("x-should-retry")).toBe("false");
    const body = res.json() as { error: string; secret_url: string };
    expect(body.error).toBe("no_service");
    // The link is the whole point of the response, and it is assembled from
    // APP_URL plus the workspace id — both of which a restructure can drop.
    expect(body.secret_url).toContain(GATEWAY_APP_URL);
  });

  scenario("passes a credentialed 401 through untouched", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({ status: 401, body: '{"error":"upstream says no"}' });
    await cx.seed({
      permitAll: true,
      secrets: [
        {
          hostPattern: "127.0.0.1",
          headerName: "x-test-key",
          value: "sk-e2e-guidance",
        },
      ],
    });
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    // The negative control. A credential WAS injected, so the 401 is the
    // upstream's real verdict and the gateway must not editorialise it.
    expect(res.status).toBe(401);
    expect(res.body).toContain("upstream says no");
    expect(res.header("x-should-retry")).toBeUndefined();
  });

  scenario("forwards a 400 that is not about credentials", async (cx) => {
    const upstream = await cx.upstream();
    const body = '{"error":"invalid_argument","message":"field required"}';
    upstream.respond({ status: 400, body });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    // A 400 is sniffed for auth wording before being rewritten. This one has
    // none, so it must arrive byte-identical — the sniff must not swallow
    // ordinary validation errors.
    expect(res.status).toBe(400);
    expect(res.body).toBe(body);
    expect(res.header("x-should-retry")).toBeUndefined();
  });

  scenario("rewrites a 400 that reads as an auth failure", async (cx) => {
    const upstream = await cx.upstream();
    upstream.respond({ status: 400, body: '{"error":"invalid API key"}' });
    await cx.seed();
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(400);
    expect(res.json()).toMatchObject({ error: "no_service" });
    expect(res.header("x-should-retry")).toBe("false");
  });

  /**
   * A web page is the site's own answer for a person, not an API asking for
   * a key (onecli/onecli#650): a bot wall on an unknown host reaches the
   * agent as the site sent it, so the agent can tell it hit a challenge
   * instead of being told to add a key that would not get past it.
   */
  interface WebPage {
    readonly name: string;
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }
  const challengePage: WebPage = {
    name: "a Cloudflare challenge page",
    status: 403,
    headers: {
      "content-type": "text/html; charset=UTF-8",
      "cf-mitigated": "challenge",
    },
    body: "<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>",
  };
  const webPages: ReadonlyArray<WebPage> = [
    challengePage,
    {
      // Cloudflare's header alone marks a challenge, whatever its body.
      name: "a challenge marked only by cf-mitigated",
      status: 403,
      headers: {
        "content-type": "application/json",
        "cf-mitigated": "challenge",
      },
      body: '{"error":"challenge"}',
    },
    {
      name: "a 401 sign-in page",
      status: 401,
      headers: { "content-type": "text/html" },
      body: "<html><body>Please sign in</body></html>",
    },
    {
      // Its words read as an auth failure: the page still wins.
      name: "a 400 page that mentions an API key",
      status: 400,
      headers: { "content-type": "application/xhtml+xml" },
      body: "<html><body><p>invalid API key</p></body></html>",
    },
  ];
  for (const page of webPages) {
    scenario(`forwards ${page.name} from an unknown host`, async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond(page);
      await cx.seed();
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/item/view"),
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(page.status);
      expect(res.body).toBe(page.body);
      expect(res.header("content-type")).toBe(page.headers["content-type"]);
      expect(res.header("cf-mitigated")).toBe(page.headers["cf-mitigated"]);
      expect(res.header("x-should-retry")).toBeUndefined();
    });
  }

  scenario("keeps guidance for a known app's challenge page", async (cx) => {
    // The vault has nothing, and the host is an app OneCLI knows: adding
    // its key is the fix, so the nudge stays even on a web page.
    await cx.seed();
    const proxy = await startForwardProxy({ respond: () => challengePage });
    try {
      const gw = await cx.startGateway({
        env: {
          HTTP_PROXY: proxy.url,
          HTTPS_PROXY: proxy.url,
          NO_PROXY: "127.0.0.1",
        },
      });
      const res = await throughProxy(gw.origin, {
        url: "http://api.resend.com/emails",
        token: cx.ids.sessionToken,
        timeoutMs: 30_000,
      });

      expect(proxy.requests()).toHaveLength(1);
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({ error: "no_service" });
      expect(res.header("x-should-retry")).toBe("false");
    } finally {
      await proxy.close();
    }
  });
});
