import { describe, expect, vi } from "vitest";

import {
  E2E_PEPPER,
  E2E_PEPPER_EARLIER,
  newToken,
  oldKey,
  pepperHex,
  storedHash,
} from "../src/credentials.js";
import { seedOldKey } from "../src/old-key.js";
import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * Credential families at the gateway, on the real binary.
 *
 * Each family is accepted in one place only: an agent's credential on the
 * proxy, an old key on the browser routes, and a connect token or a managing
 * key nowhere. Every hash here is made by the API's own code and checked by
 * the gateway, so a drift between the two fails these.
 */

const SECRET = "sk-e2e-agent-credential-value";
const pepper = { CREDENTIAL_PEPPER_SECRET: E2E_PEPPER };

const withSecret = {
  grantAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

/** A credential row for the scenario's agent, hashed under `pepperSecret`. */
const giveCredential = async (
  cx: Cx,
  token: string,
  tokenId: string,
  pepperSecret: string = E2E_PEPPER,
  extra: { expiresAt?: Date } = {},
): Promise<string> => {
  const id = `${cx.ids.agent}-cred-${tokenId}`;
  // One live credential per agent: this one replaces the seeded one.
  await cx.db.prisma.agentCredential.updateMany({
    where: { agentId: cx.ids.agent, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await cx.db.prisma.agentCredential.create({
    data: {
      id,
      organizationId: cx.ids.org,
      agentId: cx.ids.agent,
      tokenId,
      secretHash: storedHash(token, pepperSecret),
      createdVia: "connect",
      createdBy: "e2e",
      ...extra,
    },
  });
  return id;
};

/** An old key of the scenario's person, as the product stores one: a row
 * that holds its hash and no plain value. */
const moveKey = (
  cx: Cx,
  name: string,
  key: string,
  options: { workspace: boolean; pepperSecret?: string },
): Promise<string> =>
  seedOldKey(cx.db.prisma, {
    id: `${cx.ids.workspace}-moved-${name}`,
    key,
    userId: cx.ids.user,
    organizationId: cx.ids.org,
    workspaceId: options.workspace ? cx.ids.workspace : null,
    name,
    pepperSecret: options.pepperSecret,
  });

/** No pepper in the gateway's environment at all. `startGateway` gives one
 * by default, so a gateway without it leaves the name out on purpose. */
const NO_PEPPER = { unsetEnv: ["CREDENTIAL_PEPPER_SECRET"] };

const me = (origin: string, token: string, workspace?: string) =>
  fetch(`${origin}/me`, {
    headers: {
      authorization: `Bearer ${token}`,
      ...(workspace ? { "x-workspace-id": workspace } : {}),
    },
  });

const pending = (origin: string, token: string, workspace?: string) =>
  fetch(`${origin}/v1/approvals/pending?wait=0`, {
    headers: {
      authorization: `Bearer ${token}`,
      ...(workspace ? { "x-workspace-id": workspace } : {}),
    },
  });

describe("credential families at the gateway", () => {
  scenario(
    "an agent's credential gets through the proxy, and only while it is live",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(withSecret);
      const made = newToken("oc_agent_");
      const credentialId = await giveCredential(cx, made.token, made.tokenId);
      const gw = await cx.startGateway({ env: pepper });

      const ok = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: made.token,
      });
      expect(ok.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      // The stored secret was injected for an agent that proved itself with
      // a hashed credential, and the credential itself went nowhere.
      expect(seen?.header("x-test-key")).toBe(SECRET);
      expect(JSON.stringify(seen?.headers)).not.toContain(made.secret);
      expect(
        (await connectThroughProxy(gw.origin, upstream.authority, made)).status,
      ).toBe(200);

      // The use is recorded.
      await vi.waitFor(
        async () => {
          const row = await cx.db.prisma.agentCredential.findUniqueOrThrow({
            where: { id: credentialId },
          });
          expect(row.lastUsedAt).not.toBeNull();
        },
        { timeout: 10_000, interval: 100 },
      );

      // The right id with another secret: the hash decides.
      const forged = newToken("oc_agent_");
      const wrongSecret = `oc_agent_${made.tokenId}_${forged.secret}`;
      for (const token of [wrongSecret, forged.token]) {
        expect(
          (
            await throughProxy(gw.origin, {
              url: upstream.url("/v1/models"),
              token,
            })
          ).status,
        ).toBe(407);
        expect(
          (await connectThroughProxy(gw.origin, upstream.authority, { token }))
            .status,
        ).toBe(407);
      }

      // Expired: it stops at once, with the response still cached and no
      // flush sent. The door checks the credential on every request.
      await cx.db.prisma.agentCredential.update({
        where: { id: credentialId },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(407);
      await cx.db.prisma.agentCredential.update({
        where: { id: credentialId },
        data: { expiresAt: new Date(Date.now() + 3_600_000) },
      });
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(200);

      // Stopped: the same.
      await cx.db.prisma.agentCredential.update({
        where: { id: credentialId },
        data: { revokedAt: new Date() },
      });
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(407);
      expect(
        (await connectThroughProxy(gw.origin, upstream.authority, made)).status,
      ).toBe(407);
      // Two requests reached the upstream: the first, and the one after the
      // expiry was moved ahead. No refused one did.
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "the proxy refuses every credential that is not an agent's",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true, withOrgApiKey: true });
      const gw = await cx.startGateway({ env: pepper });

      // Positive control, first: the throttle below then blocks this
      // address. The scenario's agent credential works.
      const ok = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.agentToken,
      });
      expect(ok.status).toBe(200);

      // Every family but an agent's credential, old agent tokens included,
      // is refused before any lookup.
      const tokens = {
        oldAgentToken: `aoc_${cx.ids.nonce}old`,
        firstAgentToken: `oat_${cx.ids.nonce}first`,
        managingKey: newToken("oc_key_").token,
        connectToken: newToken("oc_connect_").token,
        agentCredentialNoRow: newToken("oc_agent_").token,
        oldKey: oldKey("oc_"),
        oldOrgKey: oldKey("oc_org_"),
        noPrefix: `e2e-${cx.ids.nonce}-bare-token`,
      };
      // The keys a person really holds are no agent credential either.
      for (const [name, token] of [
        ...Object.entries(tokens),
        ["seededKey", cx.ids.apiKey],
        ["seededOrgKey", cx.ids.orgApiKey],
      ] as const) {
        const absolute = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token,
        });
        expect(absolute.status, `GET with ${name}`).toBe(407);
        const connect = await connectThroughProxy(
          gw.origin,
          upstream.authority,
          { token },
        );
        expect(connect.status, `CONNECT with ${name}`).toBe(407);
      }
      expect(upstream.requests()).toHaveLength(1);

      // Each refusal says why, by family and never by token. An old agent
      // token, like any token with no known prefix, is `unknown`.
      await vi.waitFor(
        () => {
          const refusals = gw
            .logs()
            .split("\n")
            .filter((line) =>
              line.includes("connect refused: not an agent credential"),
            );
          for (const family of [
            "unknown",
            "managing_key",
            "connect_token",
            "old_workspace_key",
            "old_org_key",
          ]) {
            expect(
              refusals.some((line) => line.includes(`"family":"${family}"`)),
              family,
            ).toBe(true);
          }
          for (const token of Object.values(tokens)) {
            expect(refusals.join("\n")).not.toContain(token);
          }
        },
        { timeout: 10_000, interval: 100 },
      );

      // And on the browser routes an old agent token is nothing, in either
      // prefix: no key lookup, a failed session, 401.
      for (const token of [tokens.firstAgentToken, tokens.oldAgentToken]) {
        expect((await me(gw.origin, token)).status).toBe(401);
        expect((await me(gw.origin, token, cx.ids.workspace)).status).toBe(401);
        expect((await pending(gw.origin, token)).status).toBe(401);
      }
    },
  );

  scenario(
    "the browser routes refuse an agent credential, a connect token and a managing key",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const agent = newToken("oc_agent_");
      await giveCredential(cx, agent.token, agent.tokenId);
      const tokens = {
        agent: agent.token,
        connect: newToken("oc_connect_").token,
        key: newToken("oc_key_").token,
      };
      // Traps: an old key's row holding each token's hash. A lookup by
      // hash that did not check the token's shape first would accept it.
      for (const [name, token] of Object.entries(tokens)) {
        await moveKey(cx, `trap-${name}`, token, { workspace: true });
      }
      const gw = await cx.startGateway({ env: pepper });

      for (const [name, token] of Object.entries(tokens)) {
        for (const workspace of [undefined, cx.ids.workspace]) {
          const res = await me(gw.origin, token, workspace);
          expect(res.status, `/me with ${name}`).toBe(401);
          // The same body as any other bad key.
          expect(await res.text()).toBe("invalid API key");
          expect(
            (await pending(gw.origin, token, workspace)).status,
            `approvals with ${name}`,
          ).toBe(401);
          const flush = await fetch(`${gw.origin}/v1/cache/invalidate`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              ...(workspace ? { "x-workspace-id": workspace } : {}),
            },
          });
          expect(flush.status, `flush with ${name}`).toBe(401);
        }
      }
      // The gateway said which family it refused, and looked nothing up.
      await vi.waitFor(
        () => {
          const logs = gw.logs();
          for (const family of [
            "agent_credential",
            "connect_token",
            "managing_key",
          ]) {
            expect(logs).toContain(`"family":"${family}"`);
          }
        },
        { timeout: 10_000, interval: 100 },
      );

      // Positive control: the person's old key works on the same route.
      const ok = await me(gw.origin, cx.ids.apiKey);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe(cx.ids.user);
    },
  );

  scenario(
    "an old key works by its hashed row, and a key of the same shape with no row is refused",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const key = oldKey("oc_");
      const orgKey = oldKey("oc_org_");
      await moveKey(cx, "ws", key, { workspace: true });
      await moveKey(cx, "org", orgKey, { workspace: false });
      const gw = await cx.startGateway({ env: pepper });

      // What the released SDK does with each key.
      const ws = await me(gw.origin, key);
      expect(ws.status).toBe(200);
      expect(await ws.text()).toBe(cx.ids.user);
      expect((await pending(gw.origin, key)).status).toBe(200);
      // An organization key names its workspace on a workspace route.
      expect((await me(gw.origin, orgKey)).status).toBe(401);
      expect((await me(gw.origin, orgKey, cx.ids.workspace)).status).toBe(200);
      expect((await pending(gw.origin, orgKey, cx.ids.workspace)).status).toBe(
        200,
      );

      // A key of the exact old shape that no row holds, on this gateway
      // that has the pepper: the 401 of an unknown key, with the one body
      // every bad key gets, on every route and with or without a workspace
      // named. Nothing else stores a key, so there is no other way in.
      const unknown = { oc_: oldKey("oc_"), oc_org_: oldKey("oc_org_") };
      for (const [shape, token] of Object.entries(unknown)) {
        for (const workspace of [undefined, cx.ids.workspace]) {
          const res = await me(gw.origin, token, workspace);
          expect(res.status, `/me with an unknown ${shape} key`).toBe(401);
          expect(await res.text()).toBe("invalid API key");
          expect(
            (await pending(gw.origin, token, workspace)).status,
            `approvals with an unknown ${shape} key`,
          ).toBe(401);
        }
      }
      // The refusals came from the key lookup, not from a gateway that
      // could not hash: the same gateway accepts the stored keys.
      expect((await me(gw.origin, key)).status).toBe(200);
      expect((await me(gw.origin, cx.ids.apiKey)).status).toBe(200);

      // Revoked: it stops.
      await cx.db.prisma.managingKey.updateMany({
        where: { organizationId: cx.ids.org },
        data: { revokedAt: new Date() },
      });
      expect((await me(gw.origin, key)).status).toBe(401);
      expect((await me(gw.origin, orgKey, cx.ids.workspace)).status).toBe(401);
    },
  );

  scenario(
    "a credential hashed with an earlier pepper works while that value is listed, and stops when it is removed",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true });
      // Both hashed under the EARLIER pepper, as before a rotation.
      const agent = newToken("oc_agent_");
      const credentialId = await giveCredential(
        cx,
        agent.token,
        agent.tokenId,
        E2E_PEPPER_EARLIER,
      );
      const key = oldKey("oc_");
      const keyId = await moveKey(cx, "ws", key, {
        workspace: true,
        pepperSecret: E2E_PEPPER_EARLIER,
      });
      const proxied = async (origin: string): Promise<number> =>
        (
          await throughProxy(origin, {
            url: upstream.url("/v1/models"),
            token: agent.token,
          })
        ).status;
      const hashes = async () => ({
        credential: (
          await cx.db.prisma.agentCredential.findUniqueOrThrow({
            where: { id: credentialId },
          })
        ).secretHash,
        key: (
          await cx.db.prisma.managingKey.findUniqueOrThrow({
            where: { id: keyId },
          })
        ).secretHash,
      });
      const underEarlier = await hashes();

      // Rotated, and the earlier value was NOT kept: both are refused, and
      // nothing is rewritten.
      const removed = await cx.startGateway({ env: pepper });
      expect(await proxied(removed.origin)).toBe(407);
      expect((await me(removed.origin, key)).status).toBe(401);
      expect(await hashes()).toEqual(underEarlier);
      await removed.stop();

      // Rotated, with the earlier value listed: both work.
      const rotating = await cx.startGateway({
        env: {
          ...pepper,
          // A list: values that are too short or blank are skipped.
          CREDENTIAL_PEPPER_SECRET_OLD: `short, ${E2E_PEPPER_EARLIER} ,`,
        },
      });
      expect(await proxied(rotating.origin)).toBe(200);
      expect((await me(rotating.origin, key)).status).toBe(200);
      // And each is stored again under the current pepper, exactly as the
      // API would store it.
      await vi.waitFor(
        async () => {
          expect(await hashes()).toEqual({
            credential: storedHash(agent.token, E2E_PEPPER),
            key: storedHash(key, E2E_PEPPER),
          });
        },
        { timeout: 10_000, interval: 100 },
      );
      await rotating.stop();

      // The earlier value removed again: both still work, because they
      // were used while it was listed.
      const after = await cx.startGateway({ env: pepper });
      expect(await proxied(after.origin)).toBe(200);
      expect((await me(after.origin, key)).status).toBe(200);
      await after.stop();

      // An earlier value alone, with no current one, is no pepper.
      const onlyEarlier = await cx.startGateway({
        ...NO_PEPPER,
        env: { CREDENTIAL_PEPPER_SECRET_OLD: E2E_PEPPER },
      });
      expect(await proxied(onlyEarlier.origin)).toBe(407);
      expect((await me(onlyEarlier.origin, key)).status).toBe(401);
    },
  );

  scenario(
    "with no pepper the gateway starts, warns once, and refuses every hashed credential",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true });
      const agent = newToken("oc_agent_");
      await giveCredential(cx, agent.token, agent.tokenId);
      const key = oldKey("oc_");
      await moveKey(cx, "ws", key, { workspace: true });

      const withoutPepper: ReadonlyArray<{
        readonly env?: Record<string, string>;
        readonly unsetEnv?: readonly string[];
      }> = [
        // Not set at all.
        NO_PEPPER,
        { env: { CREDENTIAL_PEPPER_SECRET: "" } },
        // 31 characters: one short.
        {
          env: { CREDENTIAL_PEPPER_SECRET: "0123456789012345678901234567890" },
        },
      ];
      for (const options of withoutPepper) {
        const gw = await cx.startGateway(options);
        // Refused, on every request, and never by any other path.
        for (let i = 0; i < 3; i += 1) {
          expect(
            (
              await throughProxy(gw.origin, {
                url: upstream.url("/v1/models"),
                token: agent.token,
              })
            ).status,
          ).toBe(407);
          expect(
            (await connectThroughProxy(gw.origin, upstream.authority, agent))
              .status,
          ).toBe(407);
          expect((await me(gw.origin, key)).status).toBe(401);
          // The fixture's own key is stored the same way: refused too.
          expect((await me(gw.origin, cx.ids.apiKey)).status).toBe(401);
        }
        // One warning, written at start, naming the setting and no value.
        const warnings = gw
          .logs()
          .split("\n")
          .filter((line) => line.includes("CREDENTIAL_PEPPER_SECRET"));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('"level":"WARN"');
        expect(warnings[0]).not.toContain("0123456789012345678901234567890");
        await gw.stop();
      }

      // With the pepper, the same gateway binary says nothing about it.
      const gw = await cx.startGateway({ env: pepper });
      expect((await me(gw.origin, key)).status).toBe(200);
      expect((await me(gw.origin, cx.ids.apiKey)).status).toBe(200);
      expect(gw.logs()).not.toContain("CREDENTIAL_PEPPER_SECRET");
    },
  );

  scenario(
    "no key, hash or pepper reaches the gateway's output",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true, withOrgApiKey: true });
      const agent = newToken("oc_agent_");
      await giveCredential(cx, agent.token, agent.tokenId, E2E_PEPPER_EARLIER);
      const key = oldKey("oc_");
      const orgKey = oldKey("oc_org_");
      const keyId = await moveKey(cx, "ws", key, { workspace: true });
      const orgKeyId = await moveKey(cx, "org", orgKey, { workspace: false });
      const strangers = {
        agent: newToken("oc_agent_"),
        connect: newToken("oc_connect_"),
        managing: newToken("oc_key_"),
      };
      const unknownKey = oldKey("oc_");
      const gw = await cx.startGateway({
        env: {
          ...pepper,
          CREDENTIAL_PEPPER_SECRET_OLD: E2E_PEPPER_EARLIER,
          // Everything the gateway is willing to log.
          RUST_LOG: "debug",
        },
      });

      // Every path that handles a credential: accepted, refused, wrong
      // secret, wrong family, on the proxy and on the browser routes.
      const wrongSecret = `oc_agent_${agent.tokenId}_${strangers.agent.secret}`;
      const proxyTokens = [
        agent.token,
        wrongSecret,
        strangers.agent.token,
        strangers.connect.token,
        strangers.managing.token,
        key,
        cx.ids.agentToken,
        cx.ids.apiKey,
      ];
      for (const token of proxyTokens) {
        await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token,
        });
        await connectThroughProxy(gw.origin, upstream.authority, { token });
      }
      const browserTokens = [
        key,
        orgKey,
        unknownKey,
        cx.ids.apiKey,
        cx.ids.orgApiKey,
        agent.token,
        strangers.connect.token,
        strangers.managing.token,
      ];
      for (const token of browserTokens) {
        await me(gw.origin, token);
        await pending(gw.origin, token);
        await pending(gw.origin, token, cx.ids.workspace);
      }
      // The lines this is about were written: the span of the approvals
      // poll carries the label of each accepted key.
      await vi.waitFor(
        () => {
          const logs = gw.logs();
          // Each accepted key is named by its row's id, the fixture's
          // two keys as well. Never by any part of the key.
          expect(logs).toContain(`"auth_method":"api_key:${keyId}"`);
          expect(logs).toContain(`"auth_method":"org_api_key:${orgKeyId}"`);
          expect(logs).toContain(
            `"auth_method":"api_key:${cx.ids.workspace}-key"`,
          );
          expect(logs).toContain(
            `"auth_method":"org_api_key:${cx.ids.workspace}-org-key"`,
          );
          // The credential's id is the most a line says about it.
          expect(logs).toContain(agent.tokenId);
        },
        { timeout: 10_000, interval: 100 },
      );
      await gw.stop();
      const logs = gw.logs();

      const forbidden: Record<string, string> = {
        "the pepper": E2E_PEPPER,
        "the earlier pepper": E2E_PEPPER_EARLIER,
        "the derived pepper": pepperHex(E2E_PEPPER),
        "the earlier derived pepper": pepperHex(E2E_PEPPER_EARLIER),
        "the agent credential": agent.token,
        "the agent credential's secret": agent.secret,
        "its hash": storedHash(agent.token, E2E_PEPPER),
        "its earlier hash": storedHash(agent.token, E2E_PEPPER_EARLIER),
        "the forged secret": strangers.agent.secret,
        "the connect token's secret": strangers.connect.secret,
        "the managing key's secret": strangers.managing.secret,
        "the moved key": key.slice(3),
        "the moved key's hash": storedHash(key, E2E_PEPPER),
        "the moved organization key": orgKey.slice(7),
        "the moved organization key's hash": storedHash(orgKey, E2E_PEPPER),
        "the unknown key": unknownKey.slice(3),
        "the fixture's key": cx.ids.apiKey.slice(3),
        "the fixture's key's hash": storedHash(cx.ids.apiKey, E2E_PEPPER),
        "the fixture's organization key": cx.ids.orgApiKey.slice(7),
        "the fixture's organization key's hash": storedHash(
          cx.ids.orgApiKey,
          E2E_PEPPER,
        ),
        "the old agent token": cx.ids.agentToken,
        // A prefix of the key would let a reader narrow the key down.
        "the fixture's key's first 12 characters": cx.ids.apiKey.slice(0, 12),
        "the moved key's first 12 characters": key.slice(0, 12),
        "the organization key's first 12 characters": orgKey.slice(0, 12),
      };
      for (const [what, value] of Object.entries(forbidden)) {
        expect(logs.includes(value), `${what} is in the gateway's output`).toBe(
          false,
        );
      }
      // The output was real: thousands of characters at debug level.
      expect(logs.length).toBeGreaterThan(5_000);
    },
  );
});
