import { describe, expect } from "vitest";

import { addSecret, permitSecret } from "../src/fixtures.js";
import { throughMitm } from "../src/mitm.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

const SECRET = "sk-e2e-injected-value";

describe("credential injection", () => {
  scenario(
    "injects the configured header into the upstream request",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      // The whole product in one assertion: a credential the client never had
      // arrived at the upstream, decrypted from a real stored ciphertext.
      expect(seen?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario("applies valueFormat when injecting", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        {
          hostPattern: "127.0.0.1",
          headerName: "authorization",
          value: SECRET,
          valueFormat: "Bearer {value}",
        },
      ],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("authorization")).toBe(`Bearer ${SECRET}`);
  });

  scenario("does not leak the session's proxy token upstream", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed();
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("proxy-authorization")).toBeUndefined();
    expect(JSON.stringify(seen?.headers)).not.toContain(cx.ids.sessionToken);
  });

  scenario(
    "does not inject on a host the secret is not scoped to",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        // Scoped to a host this request will never reach.
        secrets: [
          {
            hostPattern: "api.example.invalid",
            headerName: "x-test-key",
            value: SECRET,
          },
        ],
      });
      const gw = await cx.startGateway();

      await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBeUndefined();
    },
  );
});

/**
 * A secret's `pathPattern` narrows where its credential is allowed to go.
 *
 * `/v1/*` and `/v1*` are genuinely different — the first is boundary-aware and
 * the second is a bare prefix — and getting that backwards leaks a credential
 * onto neighbouring paths without failing anything else.
 */
describe("injection path scoping", () => {
  const scoped = (pathPattern?: string) => ({
    permitAll: true,
    secrets: [
      {
        hostPattern: "127.0.0.1",
        headerName: "x-test-key",
        value: SECRET,
        pathPattern,
      },
    ],
  });

  const injectedAt = async (
    cx: Cx,
    pathPattern: string | undefined,
    path: string,
  ): Promise<string | undefined> => {
    const upstream = await cx.upstream();
    await cx.seed(scoped(pathPattern));
    const gw = await cx.startGateway();
    await throughProxy(gw.origin, {
      url: upstream.url(path),
      token: cx.ids.sessionToken,
    });
    const [seen] = await upstream.waitForRequests(1);
    return seen?.header("x-test-key");
  };

  scenario("injects on a path inside the pattern", async (cx) => {
    expect(await injectedAt(cx, "/v1/*", "/v1/models")).toBe(SECRET);
  });

  scenario("injects on the pattern's own prefix", async (cx) => {
    // `/v1/*` matches bare `/v1` too, not only its children.
    expect(await injectedAt(cx, "/v1/*", "/v1")).toBe(SECRET);
  });

  scenario("respects the segment boundary of a `/*` pattern", async (cx) => {
    // `/v1beta` is NOT inside `/v1/*` — the slash is required.
    expect(await injectedAt(cx, "/v1/*", "/v1beta/models")).toBeUndefined();
  });

  scenario("treats a bare `*` suffix as a plain prefix", async (cx) => {
    // The same request as above, one character different in the pattern, and
    // now it matches. This pair is the whole point.
    expect(await injectedAt(cx, "/v1*", "/v1beta/models")).toBe(SECRET);
  });

  scenario("matches against the path without its query", async (cx) => {
    expect(await injectedAt(cx, "/v1/models", "/v1/models?limit=5")).toBe(
      SECRET,
    );
  });

  scenario("defaults to every path when unset", async (cx) => {
    expect(await injectedAt(cx, undefined, "/anywhere/at/all")).toBe(SECRET);
  });
});

describe("injection shapes", () => {
  scenario("swaps authorization for an Anthropic API key", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [{ type: "anthropic", hostPattern: "127.0.0.1", value: SECRET }],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/messages"),
      token: cx.ids.sessionToken,
      headers: {
        authorization: "Bearer client-supplied-token",
        "anthropic-beta": "claude-code-20250219",
      },
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-api-key")).toBe(SECRET);
    // An API key takes no OAuth flag: the agent's betas go through as sent.
    expect(seen?.header("anthropic-beta")).toBe("claude-code-20250219");
    // The removal is the half that matters and the only place anywhere in the
    // gateway that deletes a client header. Leaving the client's own
    // authorization in place makes Anthropic reject the request outright.
    expect(seen?.header("authorization")).toBeUndefined();
  });

  // Anthropic reads an OAuth token only as a bearer beside `anthropic-beta:
  // oauth-2025-04-20`. It goes on that way whatever placeholder the agent
  // sent (an `x-api-key` one, a bearer of its own, both or none): the
  // agent's `x-api-key` goes, and the flag joins the agent's own betas.
  const OAUTH_CLIENTS: ReadonlyArray<
    readonly [string, Readonly<Record<string, string>>, string]
  > = [
    [
      "an x-api-key placeholder",
      { "x-api-key": "placeholder", "anthropic-beta": "claude-code-20250219" },
      "claude-code-20250219,oauth-2025-04-20",
    ],
    [
      "a bearer of its own",
      {
        authorization: "Bearer client-supplied-token",
        "anthropic-beta": "claude-code-20250219",
      },
      "claude-code-20250219,oauth-2025-04-20",
    ],
    [
      "both",
      {
        "x-api-key": "placeholder",
        authorization: "Bearer client-supplied-token",
      },
      "oauth-2025-04-20",
    ],
    ["neither", {}, "oauth-2025-04-20"],
  ];
  for (const [client, headers, beta] of OAUTH_CLIENTS) {
    scenario(
      `an Anthropic OAuth token goes on as a bearer with its flag: ${client}`,
      async (cx) => {
        const upstream = await cx.upstream();
        await cx.seed({
          permitAll: true,
          secrets: [
            {
              type: "anthropic",
              hostPattern: "127.0.0.1",
              value: "sk-ant-oat01-e2e-proxy",
            },
          ],
        });
        const gw = await cx.startGateway();

        await throughProxy(gw.origin, {
          url: upstream.url("/v1/messages"),
          token: cx.ids.sessionToken,
          headers,
        });

        const [seen] = await upstream.waitForRequests(1);
        expect(seen?.header("authorization")).toBe(
          "Bearer sk-ant-oat01-e2e-proxy",
        );
        expect(seen?.header("x-api-key")).toBeUndefined();
        expect(seen?.header("anthropic-beta")).toBe(beta);
      },
    );
  }

  // The regression guard for a production bug: an org-scoped API key and a
  // workspace-scoped OAuth token both reached one session. They write DIFFERENT
  // header shapes, so the later rule did not override the earlier one: the org
  // API-key rule ran first, set `x-api-key` and removed `authorization`, and
  // the workspace OAuth rule (a replace-if-present) then had nothing to
  // replace. The workspace's own choice of credential was silently swapped for
  // the org's, and Anthropic 400'd the resulting `/v1/models` calls. The
  // workspace one is the default, and a request naming no key gets it alone.
  scenario(
    "the workspace's Anthropic key goes on over the organization's",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            type: "anthropic",
            hostPattern: "127.0.0.1",
            value: "sk-ant-oat-workspace-token",
            scope: "workspace",
          },
          {
            type: "anthropic",
            hostPattern: "127.0.0.1",
            value: "sk-ant-api03-org-key",
            scope: "organization",
          },
        ],
      });
      const gw = await cx.startGateway();

      await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
        // The agent's own bearer, the shape a real Anthropic SDK sends.
        headers: { authorization: "Bearer client-supplied-token" },
      });

      const [seen] = await upstream.waitForRequests(1);
      // The workspace credential wins outright: its token is on the wire and
      // the org key never appears. Before the fix this read the other way
      // round: `authorization` undefined, `x-api-key` holding the org key.
      expect(seen?.header("authorization")).toBe(
        "Bearer sk-ant-oat-workspace-token",
      );
      expect(seen?.header("x-api-key")).toBeUndefined();
    },
  );

  // Two Anthropic keys in ONE workspace, both attached: the API side hands
  // the container the lower-id key's auth mode, so the gateway must inject
  // that same key whatever order the rows come back in. The lower id (the
  // API key) is inserted LAST, so a pick left to Postgres row order would
  // take the OAuth token and send an API-key request with no credential.
  scenario(
    "two same-scope Anthropic keys resolve to the lower id",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            type: "anthropic",
            hostPattern: "127.0.0.1",
            value: "sk-ant-oat-higher-id-token",
          },
        ],
      });
      // Sorts before the seeded `<ws>-sec-0` ("a" < "s").
      const lowerId = `${cx.ids.vault}-a-lower-id`;
      await addSecret(
        cx.db.prisma,
        cx.ids,
        {
          type: "anthropic",
          hostPattern: "127.0.0.1",
          value: "sk-ant-api03-lower-id-key",
        },
        lowerId,
      );
      await permitSecret(cx.db.prisma, cx.ids, lowerId);
      const gw = await cx.startGateway();

      await throughProxy(gw.origin, {
        url: upstream.url("/v1/messages"),
        token: cx.ids.sessionToken,
        headers: { "x-api-key": "placeholder" },
      });

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-api-key")).toBe("sk-ant-api03-lower-id-key");
      expect(seen?.header("authorization")).toBeUndefined();
    },
  );

  scenario("injects a credential into a query parameter", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        { hostPattern: "127.0.0.1", paramName: "api_key", value: SECRET },
      ],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models?limit=5"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.url).toContain(`api_key=${SECRET}`);
    // The existing query must survive alongside it.
    expect(seen?.url).toContain("limit=5");
  });

  scenario("rewrites the request path from a template", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        {
          hostPattern: "127.0.0.1",
          pathTemplate: "/bot{value}",
          value: SECRET,
        },
      ],
    });
    const gw = await cx.startGateway();

    // The agent sends a placeholder where the credential belongs; the gateway
    // repairs it, so the agent never holds the token.
    await throughProxy(gw.origin, {
      url: upstream.url("/botPLACEHOLDER/sendMessage"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    // Asserting on the URL the upstream saw is what makes this strong: a
    // regression here puts the credential somewhere the agent can read back.
    expect(seen?.url).toBe(`/bot${SECRET}/sendMessage`);
  });

  scenario("rewrites the request path by regex", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        {
          hostPattern: "127.0.0.1",
          pathRegex: "^/proj/[^/]+/",
          pathReplacement: "/proj/{value}/",
          value: SECRET,
        },
      ],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/proj/PLACEHOLDER/items"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    // Both halves are required by the injector; supplying only one silently
    // yields no injection at all, which would leave the placeholder in place.
    expect(seen?.url).toBe(`/proj/${SECRET}/items`);
  });
});

/**
 * Org-scoped secrets are a tenancy boundary, not a convenience.
 *
 * Dropping the vault fence (`db::within_vault`, or the shared ids passed to
 * `db::find_org_secrets_by_ids`) is a small change that compiles and breaks
 * no other test.
 */
describe("secret scope", () => {
  // No organization-wide pool: an organization secret reaches an agent only
  // when it is shared with the session's vault.
  scenario(
    "never injects an organization secret not shared with the vault",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        secrets: [
          {
            scope: "organization",
            hostPattern: "127.0.0.1",
            headerName: "x-test-key",
            value: SECRET,
          },
        ],
      });
      const gw = await cx.startGateway();

      await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBeUndefined();
    },
  );

  scenario("lets the workspace secret win over the org one", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        {
          scope: "organization",
          hostPattern: "127.0.0.1",
          headerName: "x-test-key",
          value: "org-level-value",
        },
        {
          hostPattern: "127.0.0.1",
          headerName: "x-test-key",
          value: SECRET,
        },
      ],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    // Both target the same header. Org first, workspace second, last write wins
    // — so the more specific level overrides the broader one.
    expect(seen?.header("x-test-key")).toBe(SECRET);
  });
});

/**
 * Two custom secrets filling the same header on one host: the agent picks
 * one with `x-onecli-service-id`, exactly like two accounts of one app.
 */
describe("custom secret disambiguation", () => {
  const COLLIDING = {
    permitAll: true,
    secrets: [
      {
        name: "Staging key",
        hostPattern: "127.0.0.1",
        headerName: "x-test-key",
        value: "staging-value",
      },
      {
        name: "Prod key",
        hostPattern: "127.0.0.1",
        headerName: "x-test-key",
        value: "prod-value",
      },
    ],
  } as const;

  scenario("answers 409 with both secrets when unpinned", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    expect(res.status).toBe(409);
    expect(res.header("x-should-retry")).toBe("false");
    const body = res.json() as {
      error: string;
      header: string;
      services: Array<{ id: string; label: string; provider: string }>;
    };
    expect(body).toMatchObject({
      error: "multiple_services",
      header: "x-onecli-service-id",
    });
    expect(body.services.map((c) => c.id).sort()).toEqual([
      `${cx.ids.vault}-sec-0`,
      `${cx.ids.vault}-sec-1`,
    ]);
    expect(body.services.map((c) => c.label).sort()).toEqual([
      "Prod key",
      "Staging key",
    ]);
    expect(body.services.every((c) => c.provider === "custom")).toBe(true);
    // No value ever reaches the agent.
    expect(res.body).not.toContain("prod-value");
    expect(res.body).not.toContain("staging-value");
  });

  scenario("injects only the pinned secret", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      headers: { "x-onecli-service-id": `${cx.ids.vault}-sec-1` },
    });

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-test-key")).toBe("prod-value");
    // The pin is a gateway instruction, never forwarded upstream.
    expect(seen?.header("x-onecli-service-id")).toBeUndefined();
    // Both choices are advertised for the next request.
    expect(res.header("x-onecli-services")).toContain(`${cx.ids.vault}-sec-0`);
  });

  scenario("rejects a pin outside the session's pool", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      headers: { "x-onecli-service-id": "someone-elses-secret" },
    });

    expect(res.status).toBe(404);
    expect(res.json()).toMatchObject({ error: "service_not_found" });
  });

  /**
   * A tool that cannot send a header still reads its proxy from
   * `HTTPS_PROXY`, username and all: `service-<id>` makes the same choice
   * for every request the tool sends, and never leaves the gateway.
   */
  scenario("the proxy username pins a secret", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      user: `service-${cx.ids.vault}-sec-1`,
    });

    expect(res.status).toBe(200);
    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-test-key")).toBe("prod-value");
    expect(seen?.header("proxy-authorization")).toBeUndefined();
  });

  scenario("the proxy username pins a secret inside a tunnel", async (cx) => {
    const upstream = await cx.upstreamTls();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const send = () =>
      throughMitm(gw.origin, {
        authority: upstream.authority,
        path: "/v1/models",
        token: cx.ids.sessionToken,
        user: `service-${cx.ids.vault}-sec-0`,
        caPath: gw.caPath,
      });

    // Every request of the session gets the same choice.
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const seen = await upstream.waitForRequests(2);
    expect(seen.map((r) => r.header("x-test-key"))).toEqual([
      "staging-value",
      "staging-value",
    ]);
  });

  scenario("a request's header outranks the proxy username", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      user: `service-${cx.ids.vault}-sec-0`,
      headers: { "x-onecli-service-id": `${cx.ids.vault}-sec-1` },
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-test-key")).toBe("prod-value");
  });

  /**
   * The header always stands. A session with ONE key for the host sends a
   * header that names nothing (a mistyped id): the call is refused, never
   * sent with that key. Both ways into the proxy.
   */
  scenario(
    "a header naming nothing is refused though one key serves the host",
    async (cx) => {
      const upstream = await cx.upstream();
      const tls = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
        ],
      });
      const gw = await cx.startGateway();
      const mistyped = { "x-onecli-service-id": `${cx.ids.vault}-sec-9` };

      // The control: with no header the key is sent.
      const plain = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(plain.status).toBe(200);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-test-key")).toBe(SECRET);

      const refused = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
        headers: mistyped,
      });
      expect(refused.status).toBe(404);
      expect(refused.json()).toMatchObject({
        error: "service_not_found",
        services: [{ id: `${cx.ids.vault}-sec-0` }],
      });
      expect(upstream.requests()).toHaveLength(1);

      // The same inside a tunnel.
      const inTunnel = await throughMitm(gw.origin, {
        authority: tls.authority,
        path: "/v1/models",
        caPath: gw.caPath,
        token: cx.ids.sessionToken,
        headers: mistyped,
      });
      expect(inTunnel.status).toBe(404);
      expect(inTunnel.json()).toMatchObject({ error: "service_not_found" });
      expect(tls.requests()).toHaveLength(0);
    },
  );

  /**
   * One proxy setting carries a command to many hosts. A username naming
   * none of the session's services on this one leaves the call as if unpinned:
   * the collision still asks, where the same id in a header is a 404.
   */
  scenario("a proxy username naming nothing here is ignored", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed(COLLIDING);
    const gw = await cx.startGateway();

    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
      user: "service-one-for-another-host",
    });

    expect(res.status).toBe(409);
    expect(res.json()).toMatchObject({ error: "multiple_services" });
    expect(upstream.requests()).toHaveLength(0);
  });

  /**
   * The planted negative control: another organization's key, for the same
   * host and header, named by the username. It is not one of the agent's
   * services, so it chooses nothing and is never injected, and the answer does
   * not reveal it.
   */
  scenario(
    "a proxy username naming another organization's key is ignored",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(COLLIDING);
      const foreign = {
        ...cx.ids,
        org: `${cx.ids.nonce}-foreign-org`,
        workspace: `${cx.ids.nonce}-foreign-ws`,
      };
      const foreignSecret = `${cx.ids.nonce}-foreign-sec`;
      await cx.db.prisma.organization.create({
        data: { id: foreign.org, name: foreign.org, slug: foreign.org },
      });
      await cx.db.prisma.workspace.create({
        data: {
          id: foreign.workspace,
          name: foreign.workspace,
          organizationId: foreign.org,
        },
      });
      await addSecret(
        cx.db.prisma,
        foreign,
        {
          name: "Foreign key",
          hostPattern: "127.0.0.1",
          headerName: "x-test-key",
          value: "foreign-value",
        },
        foreignSecret,
      );
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
        user: `service-${foreignSecret}`,
      });

      expect(res.status).toBe(409);
      // The vault's two keys, in either order, and nothing else.
      const body = res.json();
      expect(body).toHaveProperty("services.length", 2);
      expect(body).toMatchObject({
        services: expect.arrayContaining([
          expect.objectContaining({ id: `${cx.ids.vault}-sec-0` }),
          expect.objectContaining({ id: `${cx.ids.vault}-sec-1` }),
        ]),
      });
      expect(res.body).not.toContain("foreign");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario("different headers on one host are not a conflict", async (cx) => {
    const upstream = await cx.upstream();
    await cx.seed({
      permitAll: true,
      secrets: [
        { hostPattern: "127.0.0.1", headerName: "x-key-a", value: "a" },
        { hostPattern: "127.0.0.1", headerName: "x-key-b", value: "b" },
      ],
    });
    const gw = await cx.startGateway();

    await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.sessionToken,
    });

    const [seen] = await upstream.waitForRequests(1);
    expect(seen?.header("x-key-a")).toBe("a");
    expect(seen?.header("x-key-b")).toBe("b");
  });
});
