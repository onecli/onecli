import { createOnpremAuth } from "@onecli/api/lib/better-auth";
import { describe, expect } from "vitest";

import { throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import { SIGN_IN_SECRET, addSignedInPerson } from "../src/person.js";

// ── The public build ───────────────────────────────────────────────────────
//
// Boots the REAL public binary as a self-host (the default edition) and proves,
// from the outside, that seeded data for the private features changes
// nothing: no private behavior is left over even when the data is there.
// Each private feature has a twin in private/ (same seeds, opposite outcome);
// org credentials are free, so their scenarios hold on both builds.

/** A public self-host on the in-memory stores. */
const PUBLIC = {
  env: {
    // The public build has no shared stores: it runs the in-memory ones.
    SHARED_STORE_URL: "",
  },
  expectedEdition: "Onprem" as const,
};

const ORG_SECRET = "sk-e2e-org-value";
const WORKSPACE_SECRET = "sk-e2e-workspace-value";

// Several hundred credentialed calls, sent a batch at a time: past any
// free limit a metered build has. This build has no meter at all, so no
// number of calls is refused.
const CALLS_PAST_ANY_LIMIT = 520;
const CALL_BATCH = 20;
const METERED_SECRET = "sk-e2e-metered-value";
const METERED_WORLD = {
  secrets: [
    {
      hostPattern: "127.0.0.1",
      headerName: "x-metered-key",
      value: METERED_SECRET,
    },
  ],
  permitAll: true,
};

const TIERED_SECRETS = {
  secrets: [
    {
      hostPattern: "127.0.0.1",
      headerName: "x-org-key",
      value: ORG_SECRET,
      scope: "organization" as const,
    },
    {
      hostPattern: "127.0.0.1",
      headerName: "x-proj-key",
      value: WORKSPACE_SECRET,
    },
  ],
  permitAll: true,
};

// An org-scoped connection whose resolution is observable WITHOUT a socket:
// the block rule stops the forward after connect-resolution, and the policy
// 403 advertises the resolved account choices via `x-onecli-services`
// (the app-connections suite pins that contract).
const GMAIL_HOST = "gmail.googleapis.com";

const ORG_CONNECTION_WORLD = {
  permitAll: true,
  appConnections: [{ provider: "gmail", scope: "organization" as const }],
  rules: [
    {
      name: "block-gmail",
      action: "block" as const,
      targets: [{ hostPattern: GMAIL_HOST }],
    },
  ],
};

const GROUP_BLOCK = {
  rules: [
    {
      name: "group-block",
      action: "block" as const,
      scope: "organization" as const,
      identities: ["group"] as const,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

// A user-targeted rule naming a member whose ONLY workspace grant is a group
// membership. With private code the principal CTE inherits them (member of a
// granted group → a user principal); the public build resolves direct
// grant rows only, so the inheritance never happens.
const INHERITED_USER_BLOCK = {
  rules: [
    {
      name: "inherited-user-block",
      action: "block" as const,
      scope: "organization" as const,
      identities: ["user-via-group"] as const,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

// The free-arm parity guard: the same user-targeted rule with a DIRECT grant.
const DIRECT_USER_BLOCK = {
  rules: [
    {
      name: "direct-user-block",
      action: "block" as const,
      scope: "organization" as const,
      identities: ["user"] as const,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

// The resource-boundary suite's disjoint composition (org allows acme/api,
// the workspace picks acme/secrets, so the overlap is empty), plus the block rule
// that doubles as the no-egress guarantee and the unscoped-arm discriminator.
const GITHUB_HOST = "api.github.com";

const ACCESS_LIMIT_WORLD = {
  appConnections: [{ provider: "github-app", label: "acme" }],
  rules: [
    {
      name: "org: allowed repositories",
      action: "allow" as const,
      scope: "organization" as const,
      targets: [{ kind: "connection" as const, connectionIndex: 0 }],
      resources: { repositories: ["acme/api"] },
    },
    {
      name: "permission: connection",
      action: "allow" as const,
      source: "permission" as const,
      priority: 90,
      identities: ["vault" as const],
      targets: [{ kind: "connection" as const, connectionIndex: 0 }],
      resources: { repositories: ["acme/secrets"] },
    },
    {
      name: "block-github",
      action: "block" as const,
      targets: [{ hostPattern: GITHUB_HOST }],
    },
  ],
};

// An org-scope rule naming NO identities ("binds everyone" in decisions,
// the plain policy floor). Free on every deployment today.
const ORG_FLOOR_WORLD = {
  secrets: [
    {
      hostPattern: "127.0.0.1",
      headerName: "x-proj-key",
      value: WORKSPACE_SECRET,
    },
  ],
  permitAll: true,
  rules: [
    {
      name: "org-floor-block",
      action: "block" as const,
      scope: "organization" as const,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

describe("public self-host build (default edition)", () => {
  scenario(
    "an org secret not shared with the vault never injects, the workspace one does",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(TIERED_SECRETS);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      // No organization-wide pool: an org secret reaches a vault only when
      // it is shared with it.
      expect(seen?.header("x-org-key")).toBeUndefined();
      expect(seen?.header("x-proj-key")).toBe(WORKSPACE_SECRET);
    },
  );

  scenario(
    "an org-scoped app connection not shared with the vault stays out of the injection pool",
    async (cx) => {
      await cx.seed(ORG_CONNECTION_WORLD);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: `http://${GMAIL_HOST}/gmail/v1/users/me`,
        token: cx.ids.sessionToken,
      });

      // The block rule stops the request before any socket opens, and the
      // forward path advertises no account: the org-scoped connection never
      // entered the pool.
      expect(res.status).toBe(403);
      expect(res.gatewayAnswer()).toMatchObject({ error: "blocked_by_policy" });
      const advertised = JSON.parse(
        res.header("x-onecli-services") ?? "[]",
      ) as Array<{ id: string }>;
      expect(advertised.map((c) => c.id)).toEqual([]);
    },
  );

  scenario(
    "a group-bound BLOCK rule stops firing: group principals need private code",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(GROUP_BLOCK);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/anything"),
        token: cx.ids.sessionToken,
      });

      // The private lane (private/private-build.test.ts) proves this same world
      // blocks. Here group principals are never resolved (the direct-user
      // twin runs instead of the group CTE), the rule's identity never
      // matches, and the request goes through. The console marks such rules
      // "Not enforced".
      expect(res.status).toBe(200);
      await upstream.waitForRequests(1);
    },
  );

  scenario(
    "a rule naming a group-inherited member stops matching",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(INHERITED_USER_BLOCK);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/anything"),
        token: cx.ids.sessionToken,
      });

      // The user's only grant is membership in a granted group: group
      // semantics. Here the direct-user twin resolves no principals at all, so
      // the user-targeted rule never matches.
      expect(res.status).toBe(200);
      await upstream.waitForRequests(1);
    },
  );

  scenario(
    "a DIRECTLY granted user still matches on the public build: user targeting stays free",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(DIRECT_USER_BLOCK);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/anything"),
        token: cx.ids.sessionToken,
      });

      // The over-removal guard: individual-user targeting is FREE, so the
      // direct-grant arm must keep enforcing on the public build.
      expect(res.status).toBe(403);
      expect(res.gatewayAnswer()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "direct-user-block",
      });
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a restricted availability posture is ignored: policy still decides",
    async (cx) => {
      await cx.seed({
        reachableApps: "restricted",
        rules: [
          {
            name: "block-gmail",
            action: "block",
            targets: [{ hostPattern: "gmail.googleapis.com" }],
          },
        ],
      });
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
        token: cx.ids.sessionToken,
      });

      // The private lane answers `app_unavailable` here (availability wins
      // over policy). Here availability resolves as open without a
      // query, and the free policy engine still decides: the block rule.
      expect(res.status).toBe(403);
      expect(res.gatewayAnswer()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "block-gmail",
      });
    },
  );

  // ── Connection access limits on the public build, end to end ──
  // The resource-boundary suite proves the private composition; this twin
  // proves the public arm: the same disjoint org-boundary ∩ workspace-pick
  // that the private build refuses for scope injects UNSCOPED here and falls
  // through to the ordinary block rule.
  // Two distinct wire bodies say which arm ran; nothing ever leaves the box.
  scenario(
    "a seeded access limit is IGNORED on the public build: the credential injects unscoped",
    async (cx) => {
      await cx.seed(ACCESS_LIMIT_WORLD);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: `http://${GITHUB_HOST}/repos/acme/api`,
        token: cx.ids.sessionToken,
      });

      // Not the scope refusal but the ordinary policy block: the request
      // sailed PAST the access limit (no limit stamped).
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "block-github",
      });
    },
  );

  // ── The org policy floor is free: FREEZE the de-facto posture ────────────
  // These parity twins pin today's shipped behavior so nobody gates the
  // floor by accident: an org-scope rule with NO identities binds everyone,
  // on both builds. (Only its group-identity arms are private, the scenarios
  // above.)
  scenario(
    "an org-scope block rule enforces on the public build: the policy floor is free",
    async (cx) => {
      await cx.seed(ORG_FLOOR_WORLD);
      const gw = await cx.startGateway(PUBLIC);

      const res = await throughProxy(gw.origin, {
        url: "http://127.0.0.1/anything",
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(403);
      expect(JSON.parse(res.body)).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "org-floor-block",
      });
    },
  );
  // The public binary has no shared stores and no extra routes. These pin
  // the two answers that differ from a self-host with private code.
  scenario(
    "a shared-store-configured public gateway refuses to start, with a neutral reason",
    async (cx) => {
      await cx.seed();
      // Refused at the startup check, before any connection is attempted.
      await expect(
        cx.startGateway({
          env: { ...PUBLIC.env, SHARED_STORE_URL: "redis://127.0.0.1:6379" },
          expectedEdition: "Onprem",
        }),
      ).rejects.toThrow(/unset SHARED_STORE_URL/);
    },
  );

  scenario(
    "the org approvals feed is not served (the unknown-route 400)",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const gw = await cx.startGateway(PUBLIC);

      const res = await fetch(`${gw.origin}/v1/org/approvals/pending`, {
        headers: { authorization: `Bearer ${cx.ids.apiKey}` },
      });

      // The gateway answers every route it does not define with a bare 400:
      // no body, which no handler of the feed would send.
      expect(res.status).toBe(400);
      expect(await res.text()).toBe("");
    },
  );

  // The sign-up library runs in the API process, which this suite does not
  // spawn: it is driven here in-process, over this scenario's own database,
  // exactly as `session.ts` mints cookies. This process installs no access
  // check, so it has no team, as the public build.
  scenario(
    "a second sign-up is refused while the owner exists, and the owner still signs in",
    async (cx) => {
      await cx.seed();
      const owner = await addSignedInPerson(cx, "owner");
      expect(owner.cookie).not.toBe("");

      const auth = createOnpremAuth({
        prisma: cx.db.prisma,
        secret: SIGN_IN_SECRET,
        baseURL: "http://127.0.0.1:10256",
      });
      const email = `${cx.ids.nonce}-second@e2e.invalid`;
      const res = await auth.api.signUpEmail({
        body: { email, password: "correct horse battery staple", name: "x" },
        asResponse: true,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "SIGNUP_ONE_PERSON" });
      expect(
        await cx.db.prisma.user.findUnique({ where: { email } }),
      ).toBeNull();
    },
  );

  scenario(
    "credentialed calls are forwarded with no counting: a free organization is never limited",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({ status: 200, body: "ok" });
      // The seeded organization keeps the schema's default label, "free":
      // the one a build that meters would limit.
      await cx.seed(METERED_WORLD);
      const gw = await cx.startGateway(PUBLIC);

      for (let sent = 0; sent < CALLS_PAST_ANY_LIMIT; sent += CALL_BATCH) {
        const answers = await Promise.all(
          Array.from({ length: CALL_BATCH }, (_, i) =>
            throughProxy(gw.origin, {
              url: upstream.url(`/v1/calls/${String(sent + i)}`),
              token: cx.ids.sessionToken,
            }),
          ),
        );
        for (const res of answers) expect(res.status).toBe(200);
      }

      // Every call reached the upstream, each with the credential: none was
      // refused on the way, the last no more than the first.
      const seen = await upstream.waitForRequests(CALLS_PAST_ANY_LIMIT);
      expect(seen).toHaveLength(CALLS_PAST_ANY_LIMIT);
      for (const req of seen)
        expect(req.header("x-metered-key")).toBe(METERED_SECRET);
    },
  );
});
