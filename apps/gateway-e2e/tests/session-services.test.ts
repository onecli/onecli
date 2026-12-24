import { describe, expect } from "vitest";

import { DOOR_ENV, askCheck, useApiServices } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import { GATEWAY_APP_URL } from "../src/gateway.js";
import { throughMitm } from "../src/mitm.js";
import { savePermissions } from "../src/permissions.js";
import { stringFields, throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import { listOn, startSession, unlistFrom } from "../src/session.js";

const VAULT_VALUE = "sk-e2e-listed-vault";
const ORG_VALUE = "sk-e2e-listed-org";
/** The name a person gave a key. Never told to a session that lacks it. */
const KEY_NAME = "Payroll export key";

/**
 * What one agent session may use, end to end through the real binary.
 *
 * A service is injected only when the vault's rules pick it AND the session
 * lists it. The vault's permission says what any session of the vault may
 * do with a service. The session's list says which of them this session
 * has. Neither alone injects anything.
 *
 * The first two scenarios are separate on purpose: each nonce owns its own
 * connect cache key, so the answer for the session that lists nothing can
 * never be served to the one that lists the key. The first is the
 * fail-on-revert target: a gateway that injects without the list fails it.
 */

/** The vault's own key. */
const vaultKey = {
  hostPattern: "127.0.0.1",
  headerName: "x-vault-key",
  value: VAULT_VALUE,
};

const twoKeys = [
  vaultKey,
  {
    scope: "organization" as const,
    hostPattern: "127.0.0.1",
    headerName: "x-org-key",
    value: ORG_VALUE,
  },
];

/** The dashboard link the gateway writes, taken apart. */
const link = (url: string) => {
  const parsed = new URL(url);
  return {
    page: `${parsed.origin}${parsed.pathname}`,
    query: Object.fromEntries(parsed.searchParams.entries()),
  };
};

describe("a session's services", () => {
  scenario(
    "a session that lists nothing injects nothing, whatever the vault allows",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ permitAll: true, lists: "none", secrets: twoKeys });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      // Forwarded, just with no credential: no list, no injection, no block.
      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-vault-key")).toBeUndefined();
      expect(seen?.header("x-org-key")).toBeUndefined();
    },
  );

  scenario(
    "the same world, listed, injects: and the list never reaches past the vault",
    async (cx) => {
      const upstream = await cx.upstream();
      // The sole difference from the scenario above, on purpose: the
      // session lists both keys.
      await cx.seed({ permitAll: true, lists: "all", secrets: twoKeys });
      const gw = await cx.startGateway();

      await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-vault-key")).toBe(VAULT_VALUE);
      // The organization's key is on the list and a rule names it, and it
      // is not shared with the vault: it stays out. A list can narrow what
      // the vault gives. It can never widen it.
      expect(seen?.header("x-org-key")).toBeUndefined();
    },
  );

  scenario(
    "a listed service no rule of the vault picks is not injected",
    async (cx) => {
      const upstream = await cx.upstream();
      // Listed (the default), and no permission: the other half alone.
      await cx.seed({ secrets: [vaultKey] });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header("x-vault-key")).toBeUndefined();
    },
  );

  scenario(
    "rewrites a 401 into permission_not_set when the session lists a key the vault set no permission for",
    async (cx) => {
      // The session lists the key (the default). The vault has no
      // permission row for it: a key whose permissions were cleared, or one
      // from before permissions. The call goes out bare, and an upstream
      // auth failure must say what is true. Not no_service: the vault has
      // it. Not not_in_session: the session lists it.
      const upstream = await cx.upstream();
      upstream.respond({ status: 401, body: '{"error":"missing api key"}' });
      await cx.seed({
        secrets: [
          {
            hostPattern: "127.0.0.1",
            headerName: "x-test-key",
            value: "sk-e2e-unset",
          },
        ],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      const gw = await cx.startGateway({ env: DOOR_ENV });

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      // The upstream's status is kept, and the whole body is this.
      expect(res.status).toBe(401);
      expect(res.header("x-should-retry")).toBe("false");
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      const page = `${GATEWAY_APP_URL}/v/${cx.ids.vault}?service=${secretId}`;
      expect(res.gatewayAnswer()).toEqual({
        error: "permission_not_set",
        message: `A service for 127.0.0.1 is in this agent session, but what agents may do with it is not set. Ask your person to set it: ${page}`,
        provider: "127.0.0.1",
        service_id: secretId,
        url: page,
      });
      // One request reached the stub, with no credential.
      const seen = await upstream.waitForRequests(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.header("x-test-key")).toBeUndefined();

      // The check for the api says the same, and sends nothing.
      const checked = await askCheck(cx, gw.origin, upstream.url("/v1/models"));
      expect(checked.status).toBe(200);
      expect(checked.body).toEqual({
        code: "permission_not_set",
        decision: "no_service",
        reason:
          "This agent session includes a service for this host, but what agents may do with it is not set. Ask your person to set it. The request would be sent with no credential.",
        service: { id: secretId, kind: "secret" },
        url: page,
      });
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a key wholly at never is withheld, not blocked: the call goes out bare and a 401 becomes permission_never",
    async (cx) => {
      // "Never" on a whole service means "never give this credential". It
      // does not refuse the call. A level that refuses is still a level
      // that is set, so this is not permission_not_set either.
      const upstream = await cx.upstream();
      upstream.respond({ status: 401, body: '{"error":"missing api key"}' });
      await cx.seed({
        withApiKey: true,
        secrets: [
          {
            hostPattern: "127.0.0.1",
            headerName: "x-test-key",
            value: "sk-e2e-never",
          },
        ],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      const gw = await cx.startGateway({ env: DOOR_ENV });
      await useApiServices(cx, gw.origin);
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: secretId },
        { service: "never", tools: [] },
      );
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(res.status).toBe(401);
      expect(res.header("x-should-retry")).toBe("false");
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      const page = `${GATEWAY_APP_URL}/v/${cx.ids.vault}?service=${secretId}`;
      expect(res.gatewayAnswer()).toEqual({
        error: "permission_never",
        message: `A service for 127.0.0.1 is in this agent session, but this vault is set to never give it to agents, so the call went out without it. Only your person can change that: ${page}`,
        provider: "127.0.0.1",
        service_id: secretId,
        url: page,
      });
      // It left the gateway, with no credential.
      const seen = await upstream.waitForRequests(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.header("x-test-key")).toBeUndefined();

      // The check says what the gateway would do: send it bare. Not
      // "blocked".
      const checked = await askCheck(cx, gw.origin, upstream.url("/v1/models"));
      expect(checked.status).toBe(200);
      expect(checked.body).toEqual({
        code: "permission_never",
        decision: "no_service",
        reason:
          "This agent session includes a service for this host, but this vault is set to never give it to agents. Only your person can change that. The request would be sent with no credential.",
        service: { id: secretId, kind: "secret" },
        url: page,
      });
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "rewrites a 401 into not_in_session when the vault has a key the session does not list",
    async (cx) => {
      // The vault HAS a key for the host and allows it. This session does
      // not list it. An upstream auth failure must be rewritten into the
      // answer that names the service to add: not the generic
      // no_service (that is forwarding.test.ts's empty-vault sibling), and
      // not passed through (that is the listed case).
      const upstream = await cx.upstream();
      upstream.respond({ status: 401, body: '{"error":"missing api key"}' });
      await cx.seed({
        permitAll: true,
        lists: "none",
        secrets: [
          {
            hostPattern: "127.0.0.1",
            headerName: "x-test-key",
            value: "sk-e2e-unlisted",
            name: KEY_NAME,
          },
        ],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });

      // The upstream's status is preserved. The body is replaced with what
      // the agent can do about it.
      expect(res.status).toBe(401);
      expect(res.header("x-should-retry")).toBe("false");
      expect(res.header("x-onecli-decision")).toBe("no_credential");
      const body = stringFields(res.gatewayAnswer());
      expect(body.error).toBe("not_in_session");
      // 127.0.0.1 maps to no known app: the hostname is the fallback.
      expect(body.provider).toBe("127.0.0.1");
      // The service is named by its id.
      expect(body.service_id).toBe(secretId);
      expect(body.message).toContain(
        "A person can add it on the session's page",
      );
      // The link is the session's page on its vault.
      expect(link(body.url ?? "")).toEqual({
        page: `${GATEWAY_APP_URL}/v/${cx.ids.vault}`,
        query: { session: cx.ids.session },
      });
      // Never the value, and never the key's name.
      expect(res.body).not.toContain("sk-e2e-unlisted");
      expect(res.body).not.toContain(KEY_NAME);
      // This arm rewrites the upstream's verdict. It does not block egress:
      // exactly one request, with no credential, reached the stub.
      const seen = await upstream.waitForRequests(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.header("x-test-key")).toBeUndefined();
    },
  );

  scenario(
    "the list is read again after the vault's flush: added reaches, removed stops",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({
        permitAll: true,
        lists: "none",
        withApiKey: true,
        secrets: [vaultKey],
      });
      const secret = { secret: `${cx.ids.vault}-sec-0` };
      const gw = await cx.startGateway();
      const call = async () => {
        const before = upstream.requests().length;
        const res = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token: cx.ids.sessionToken,
        });
        expect(res.status).toBe(200);
        const seen = await upstream.waitForRequests(before + 1);
        return seen[before]?.header("x-vault-key");
      };

      expect(await call()).toBeUndefined();

      // Adding a service to a session flushes its vault, as every write of
      // the API does. Here the row is written by hand, so the flush is too.
      await listOn(cx.db.prisma, cx.ids.org, cx.ids.session, [secret]);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(await call()).toBe(VAULT_VALUE);

      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [secret]);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(await call()).toBeUndefined();
    },
  );

  scenario(
    "two sessions of one vault each get their own list, with the cache warm",
    async (cx) => {
      const upstream = await cx.upstream();
      // The scenario's session lists the first key. A second session of the
      // same vault lists the second. Both keys are allowed by the vault.
      await cx.seed({
        permitAll: true,
        lists: { secrets: [0] },
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-key-a", value: "sk-a" },
          { hostPattern: "127.0.0.1", headerName: "x-key-b", value: "sk-b" },
        ],
      });
      const second = await startSession(cx, "second", {
        lists: [{ secret: `${cx.ids.vault}-sec-1` }],
      });
      const none = await startSession(cx, "none");
      const gw = await cx.startGateway();
      const call = async (token: string) => {
        const before = upstream.requests().length;
        await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token,
        });
        const seen = await upstream.waitForRequests(before + 1);
        return [
          seen[before]?.header("x-key-a"),
          seen[before]?.header("x-key-b"),
        ];
      };

      // Twice round: the second round is answered from the cache, and one
      // session's answer must never be served to another of the same vault
      // and host.
      for (const round of ["cold", "warm"]) {
        expect(await call(cx.ids.sessionToken), round).toEqual([
          "sk-a",
          undefined,
        ]);
        expect(await call(second.token), round).toEqual([undefined, "sk-b"]);
        expect(await call(none.token), round).toEqual([undefined, undefined]);
      }
    },
  );

  scenario(
    "points a key that cannot be read at its own page, never at the session's list",
    async (cx) => {
      // The session HAS the key. Its stored value just cannot be decrypted
      // (a rotated encryption key, a damaged row). "Ask for this service"
      // would send the person to a list it is already on. Over TLS: over
      // plain http:// an unreadable credential is refused outright
      // (cleartext.test.ts) before any upstream answer.
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 401, body: '{"error":"missing api key"}' });
      await cx.seed({
        permitAll: true,
        secrets: [
          { type: "anthropic", hostPattern: "127.0.0.1", value: "sk-ant-e2e" },
        ],
      });
      const secretId = `${cx.ids.vault}-sec-0`;
      await cx.db.prisma.secret.update({
        where: { id: secretId },
        data: { encryptedValue: "AAAA:BBBB:CCCC" },
      });
      const gw = await cx.startGateway();

      const res = await throughMitm(gw.origin, {
        authority: upstream.authority,
        path: "/v1/messages",
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      });

      expect(res.status).toBe(401);
      const body = stringFields(res.gatewayAnswer());
      expect(body.error).toBe("credential_unavailable");
      expect(body.service_id).toBe(secretId);
      expect(link(body.url ?? "")).toEqual({
        page: `${GATEWAY_APP_URL}/v/${cx.ids.vault}`,
        query: { service: secretId },
      });
      const seen = await upstream.waitForRequests(1);
      expect(seen[0]?.header("x-api-key")).toBeUndefined();
    },
  );

  scenario(
    "a session that lists neither of two accounts has no choice to make",
    async (cx) => {
      await cx.seed({
        permitAll: true,
        lists: "none",
        appConnections: [{ provider: "gmail" }, { provider: "gmail" }],
        // Egress backstop: gmail.googleapis.com is a real host, and the
        // gateway must answer before anything could dial out.
        rules: [
          {
            name: "block-gmail",
            action: "block",
            targets: [{ hostPattern: "gmail.googleapis.com" }],
          },
        ],
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://gmail.googleapis.com/other/v1/thing",
        token: cx.ids.sessionToken,
      });

      // The identical request in app-connections.test.ts, where the session
      // lists both, is a 409 naming both accounts. Listing neither, there is
      // nothing to choose between, and the rule answers instead.
      expect(res.status).toBe(403);
      expect(res.gatewayAnswer()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "block-gmail",
      });
    },
  );

  scenario(
    "listing one of two accounts makes the choice: no 409, and only it is named",
    async (cx) => {
      await cx.seed({
        permitAll: true,
        lists: "none",
        appConnections: [{ provider: "gmail" }, { provider: "gmail" }],
        rules: [
          {
            name: "block-gmail",
            action: "block",
            targets: [{ hostPattern: "gmail.googleapis.com" }],
          },
        ],
      });
      const listed = `${cx.ids.vault}-conn-1`;
      await listOn(cx.db.prisma, cx.ids.org, cx.ids.session, [
        { connection: listed },
      ]);
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://gmail.googleapis.com/other/v1/thing",
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(403);
      expect(res.gatewayAnswer()).toMatchObject({ error: "blocked_by_policy" });
      // The header that names the accounts in play names the listed one
      // alone: the other account of the vault is not this session's to see.
      const named: unknown = JSON.parse(
        res.header("x-onecli-services") ?? "[]",
      );
      expect(named).toEqual([expect.objectContaining({ id: listed })]);
    },
  );
});
