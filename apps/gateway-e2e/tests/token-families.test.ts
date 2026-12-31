import { describe, expect, vi } from "vitest";

import { flushVaultCache } from "../src/control.js";
import {
  E2E_PEPPER,
  E2E_PEPPER_EARLIER,
  newToken,
  oldKey,
  pepperHex,
  storedHash,
} from "../src/credentials.js";
import {
  addAuthKey,
  addMachine,
  signInDevice,
  type MadeKey,
} from "../src/identity.js";
import { seedOldKey } from "../src/old-key.js";
import { connectThroughProxy, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import {
  endSession,
  everythingIn,
  seedSession,
  seedStarter,
  seedVault,
  sessionTheApiRefuses,
  startSession,
  type SessionSpec,
  type StartedSession,
} from "../src/session.js";

/**
 * Token families at the gateway, on the real binary.
 *
 * Each family is accepted in one place only: an agent session's token on
 * the proxy, an old key on the browser routes, and a managing key, a
 * machine's auth key and a device key nowhere. Every hash here is
 * made by the API's own code and checked by the gateway, so a drift between
 * the two fails these.
 *
 * A session's token works while the session is live: not ended, not
 * expired. Every refusal of one reads the same.
 */

const SECRET = "sk-e2e-session-token-value";

/**
 * The keys an identity starts sessions with at the API, each a real,
 * stored, unexpired key of a live identity, made by the API's own code:
 * the one the gateway could find if it looked.
 */
const IDENTITY_KEYS: ReadonlyArray<{
  readonly family: string;
  readonly prefix: string;
  readonly make: (cx: Cx) => Promise<MadeKey>;
}> = [
  {
    family: "auth_key",
    prefix: "oc_auth_",
    make: async (cx) => addAuthKey(cx, await addMachine(cx, "ci-runner")),
  },
  {
    family: "device_key",
    prefix: "oc_device_",
    make: async (cx) =>
      (await signInDevice(cx, cx.ids.starter, "dana-mbp")).key,
  },
];

const withSecret = {
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const;

/** One more session on the scenario's vault, with a token of its own, that
 * lists everything the vault holds. One hashed under another pepper is
 * written by hand: the API hashes under its current pepper only. */
const anotherSession = async (
  cx: Cx,
  tag: string,
  options: Partial<Pick<SessionSpec, "pepper" | "expiresAt">> = {},
): Promise<StartedSession> => {
  const lists = await everythingIn(cx.db.prisma, cx.ids.vault);
  return options.pepper === undefined
    ? startSession(cx, tag, { expiresAt: options.expiresAt, lists })
    : sessionTheApiRefuses(
        cx,
        tag,
        { why: "earlier-pepper", pepper: options.pepper },
        lists,
      );
};

/** Move a session's end date. */
const expireAt = (cx: Cx, sessionId: string, expiresAt: Date) =>
  cx.db.prisma.agentSession.update({
    where: { id: sessionId },
    data: { expiresAt },
  });

/** An old key of the scenario's person, as the product stores one: a row
 * that holds its hash and no plain value. */
const storeOldKey = (
  cx: Cx,
  name: string,
  key: string,
  options: { workspace: boolean; pepperSecret?: string },
): Promise<string> =>
  seedOldKey(cx.db.prisma, {
    id: `${cx.ids.vault}-old-${name}`,
    key,
    userId: cx.ids.user,
    organizationId: cx.ids.org,
    workspaceId: options.workspace ? cx.ids.vault : null,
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

describe("token families at the gateway", () => {
  scenario(
    "a session's token gets through the proxy, and only while the session is live",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true });
      const made = await anotherSession(cx, "live");
      const gw = await cx.startGateway();

      const ok = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: made.token,
      });
      expect(ok.status).toBe(200);
      const [seen] = await upstream.waitForRequests(1);
      // The stored secret was injected for a session that proved itself
      // with its hashed token, and the token itself went nowhere.
      expect(seen?.header("x-test-key")).toBe(SECRET);
      expect(JSON.stringify(seen?.headers)).not.toContain(made.secret);
      expect(
        (await connectThroughProxy(gw.origin, upstream.authority, made)).status,
      ).toBe(200);

      // The use is recorded.
      await vi.waitFor(
        async () => {
          const row = await cx.db.prisma.agentSession.findUniqueOrThrow({
            where: { id: made.id },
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
      // flush sent. The door checks the token on every request.
      await expireAt(cx, made.id, new Date(Date.now() - 1_000));
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(407);
      // Given more time: it works again on the call after the vault's flush,
      // which the API sends when it extends a session. Without the flush it
      // would work within five seconds (the gateway remembers a run-out
      // session that long, so an agent calling on costs it no lookups).
      await expireAt(cx, made.id, new Date(Date.now() + 3_600_000));
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(200);

      // Ended: the same, and whatever its end date says.
      await endSession(cx.db.prisma, made.id);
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
      // Ended stays ended: a later end date brings nothing back.
      await expireAt(cx, made.id, new Date(Date.now() + 3_600_000));
      expect(
        (
          await throughProxy(gw.origin, {
            url: upstream.url("/v1/models"),
            token: made.token,
          })
        ).status,
      ).toBe(407);
      // Two requests reached the upstream: the first, and the one after the
      // expiry was moved ahead. No refused one did.
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "an expired, an ended and a forged token are refused alike, and another organization's reaches nothing here",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed(withSecret);
      const expired = await anotherSession(cx, "expired", {
        expiresAt: new Date(Date.now() - 60_000),
      });
      const ended = await anotherSession(cx, "ended");
      await endSession(cx.db.prisma, ended.id);
      const forged = newToken("oc_agent_");
      // A session with no starter: found by nothing. By hand: the API
      // starts no session without a person.
      const orphan = await sessionTheApiRefuses(cx, "orphan", {
        why: "no-starter",
      });
      // A session on a vault with no access profile. Written by hand: the
      // api gives every vault a profile, so it never makes this state.
      const bare = `${cx.ids.vault}-bare`;
      await cx.db.prisma.workspace.create({
        data: { id: bare, name: bare, organizationId: cx.ids.org },
      });
      const noProfile = await sessionTheApiRefuses(cx, "no-profile", {
        why: "no-profile",
        vault: bare,
      });
      // A real, live session of ANOTHER organization, in this database,
      // on a vault with a profile and a starter who may use it.
      const foreign = {
        org: `${cx.ids.org}-foreign`,
        vault: `${cx.ids.vault}-foreign`,
        starter: `${cx.ids.starter}-foreign`,
        session: `${cx.ids.session}-foreign`,
        ...newToken("oc_agent_"),
      };
      await cx.db.prisma.organization.create({
        data: { id: foreign.org, name: foreign.org, slug: foreign.org },
      });
      await seedVault(cx.db.prisma, foreign.org, {
        vault: foreign.vault,
        profile: `${foreign.vault}-profile`,
      });
      await seedStarter(cx.db.prisma, foreign.org, foreign.starter);
      await seedSession(cx.db.prisma, foreign.org, {
        id: foreign.session,
        vault: foreign.vault,
        token: foreign.token,
        tokenId: foreign.tokenId,
        startedBy: foreign.starter,
        // Planted: a list row naming THIS organization's key. A list can
        // narrow what a vault gives and can never reach another vault's.
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      const gw = await cx.startGateway();

      // Positive control: the scenario's own session gets through.
      const ok = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(ok.status).toBe(200);

      const refused = {
        expired: expired.token,
        ended: ended.token,
        forged: forged.token,
        "a wrong secret": `oc_agent_${ended.tokenId}_${forged.secret}`,
        "no starter": orphan.token,
        "a vault with no profile": noProfile.token,
      };
      const answers: Record<string, string> = {};
      for (const [what, token] of Object.entries(refused)) {
        const res = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token,
        });
        expect(res.status, what).toBe(407);
        // The whole answer but its date: status, headers and body.
        const headers = Object.fromEntries(
          Object.entries(res.headers).filter(([name]) => name !== "date"),
        );
        answers[what] = JSON.stringify({ headers, body: res.body });
        const connect = await connectThroughProxy(
          gw.origin,
          upstream.authority,
          { token },
        );
        expect(connect.status, `CONNECT, ${what}`).toBe(407);
      }
      // Nothing in an answer tells one refusal from another.
      expect(new Set(Object.values(answers)).size).toBe(1);
      // And no answer names a session or a vault.
      for (const said of Object.values(answers)) {
        for (const name of [expired.id, ended.id, cx.ids.vault, bare]) {
          expect(said).not.toContain(name);
        }
      }
      expect(upstream.requests()).toHaveLength(1);

      // The other organization's token is a good token: it is that
      // organization's session, and it reaches nothing of this one. The
      // same call leaves with no credential, though its list names this
      // organization's key.
      const other = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: foreign.token,
      });
      expect(other.status).toBe(200);
      const [, seen] = await upstream.waitForRequests(2);
      expect(seen?.header("x-test-key")).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(SECRET);
    },
  );

  scenario(
    "the proxy refuses every token that is not a session's",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true, withOrgApiKey: true });
      const gw = await cx.startGateway();

      // Positive control, first: the throttle below then blocks this
      // address. The scenario's session token works.
      const ok = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(ok.status).toBe(200);

      // Every family but a session's token, tokens of an unknown prefix
      // included, is refused before any lookup. The list stays this long
      // on purpose: a few more refusals from this one address and the
      // throttle answers 429 instead. The poll and connect token shapes
      // are in the gateway's own test (`session_pg_refuses_every_other_family`).
      const tokens = {
        unknownPrefix: `tok_${cx.ids.nonce}old`,
        otherUnknownPrefix: `tkn_${cx.ids.nonce}first`,
        managingKey: newToken("oc_key_").token,
        sessionTokenNoRow: newToken("oc_agent_").token,
        oldKey: oldKey("oc_"),
        oldOrgKey: oldKey("oc_org_"),
        noPrefix: `e2e-${cx.ids.nonce}-bare-token`,
      };
      // The keys a person really holds are no session token either.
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

      // Each refusal says why, by family and never by token. A token of a prefix
      // nobody makes is `unknown`.
      await vi.waitFor(
        () => {
          const refusals = gw
            .logs()
            .split("\n")
            .filter((line) =>
              line.includes("connect refused: not a session's token"),
            );
          for (const family of [
            "unknown",
            "managing_key",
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

      // And on the browser routes a token of an unknown prefix is nothing:
      // no key lookup, no sign-in, 401.
      for (const token of [tokens.otherUnknownPrefix, tokens.unknownPrefix]) {
        expect((await me(gw.origin, token)).status).toBe(401);
        expect((await me(gw.origin, token, cx.ids.vault)).status).toBe(401);
        expect((await pending(gw.origin, token)).status).toBe(401);
      }
    },
  );

  scenario(
    "the browser routes refuse a session's token and a managing key",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const tokens = {
        // A live session's real token.
        session: cx.ids.sessionToken,
        key: newToken("oc_key_").token,
      };
      // Traps: an old key's row holding each token's hash. A lookup by
      // hash that did not check the token's shape first would accept it.
      for (const [name, token] of Object.entries(tokens)) {
        await storeOldKey(cx, `trap-${name}`, token, { workspace: true });
      }
      const gw = await cx.startGateway();

      for (const [name, token] of Object.entries(tokens)) {
        for (const workspace of [undefined, cx.ids.vault]) {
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
          for (const family of ["session_token", "managing_key"]) {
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

  for (const { family, prefix, make } of IDENTITY_KEYS) {
    scenario(
      `a live ${family} is refused on every door, named by its family and never by its value`,
      async (cx) => {
        const upstream = await cx.upstream();
        await cx.seed({ ...withSecret, withApiKey: true });
        const made = await make(cx);
        expect(made.token.startsWith(prefix)).toBe(true);
        // A trap: an old key's row holding the key's hash. A lookup by
        // hash that read neither the family nor the key's shape first
        // would accept it.
        await storeOldKey(cx, `trap-${family}`, made.token, {
          workspace: true,
        });
        const gw = await cx.startGateway();
        const { token } = made;

        // The proxy, both forms.
        const absolute = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token,
        });
        expect(absolute.status).toBe(407);
        expect(
          (await connectThroughProxy(gw.origin, upstream.authority, { token }))
            .status,
        ).toBe(407);
        // The address form: the 401 of every credential that is no session's.
        const addressed = await fetch(
          `${gw.origin}/r/${upstream.authority}/v1/models`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        expect(addressed.status).toBe(401);
        // The browser routes: the same body as any other bad key.
        for (const workspace of [undefined, cx.ids.vault]) {
          const res = await me(gw.origin, token, workspace);
          expect(res.status).toBe(401);
          expect(await res.text()).toBe("invalid API key");
          expect((await pending(gw.origin, token, workspace)).status).toBe(401);
        }
        expect(upstream.requests()).toHaveLength(0);

        // Each door named the family, and never the key.
        await vi.waitFor(
          () => {
            const logs = gw.logs();
            expect(logs).toContain("connect refused: not a session's token");
            expect(logs).toContain(
              "api key auth: this kind of credential is not accepted here",
            );
            expect(logs).toContain(`"family":"${family}"`);
            expect(logs).not.toContain(token);
          },
          { timeout: 10_000, interval: 100 },
        );
        // The gateway writes nothing to the key's row or its identity's: only
        // the API records a key's use. This does not show that no lookup
        // ran. The gateway's own unit tests show that, with a database that
        // cannot be reached.
        const key = await cx.db.prisma.identityAuthKey.findUniqueOrThrow({
          where: { id: made.id },
          select: {
            lastUsedAt: true,
            identity: { select: { lastUsedAt: true } },
          },
        });
        expect(key).toEqual({
          lastUsedAt: null,
          identity: { lastUsedAt: null },
        });

        // Positive control: the scenario's session token still gets through.
        const ok = await throughProxy(gw.origin, {
          url: upstream.url("/v1/models"),
          token: cx.ids.sessionToken,
        });
        expect(ok.status).toBe(200);
      },
    );
  }

  scenario(
    "an old key works by its hashed row, and a key of the same shape with no row is refused",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const key = oldKey("oc_");
      const orgKey = oldKey("oc_org_");
      await storeOldKey(cx, "ws", key, { workspace: true });
      await storeOldKey(cx, "org", orgKey, { workspace: false });
      const gw = await cx.startGateway();

      // What the released SDK does with each key.
      const ws = await me(gw.origin, key);
      expect(ws.status).toBe(200);
      expect(await ws.text()).toBe(cx.ids.user);
      expect((await pending(gw.origin, key)).status).toBe(200);
      // An organization key names its workspace on a workspace route.
      expect((await me(gw.origin, orgKey)).status).toBe(401);
      expect((await me(gw.origin, orgKey, cx.ids.vault)).status).toBe(200);
      expect((await pending(gw.origin, orgKey, cx.ids.vault)).status).toBe(200);

      // A key of the exact old shape that no row holds, on this gateway
      // that has the pepper: the 401 of an unknown key, with the one body
      // every bad key gets, on every route and with or without a workspace
      // named. Nothing else stores a key, so there is no other way in.
      const unknown = { oc_: oldKey("oc_"), oc_org_: oldKey("oc_org_") };
      for (const [shape, token] of Object.entries(unknown)) {
        for (const workspace of [undefined, cx.ids.vault]) {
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
      expect((await me(gw.origin, orgKey, cx.ids.vault)).status).toBe(401);
    },
  );

  scenario(
    "a token hashed with an earlier pepper works while that value is listed, and stops when it is removed",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true });
      // Both hashed under the EARLIER pepper, as before a rotation.
      const session = await anotherSession(cx, "earlier", {
        pepper: E2E_PEPPER_EARLIER,
      });
      const key = oldKey("oc_");
      const keyId = await storeOldKey(cx, "ws", key, {
        workspace: true,
        pepperSecret: E2E_PEPPER_EARLIER,
      });
      const proxied = async (origin: string): Promise<number> =>
        (
          await throughProxy(origin, {
            url: upstream.url("/v1/models"),
            token: session.token,
          })
        ).status;
      const hashes = async () => ({
        session: (
          await cx.db.prisma.agentSession.findUniqueOrThrow({
            where: { id: session.id },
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
      const removed = await cx.startGateway();
      expect(await proxied(removed.origin)).toBe(407);
      expect((await me(removed.origin, key)).status).toBe(401);
      expect(await hashes()).toEqual(underEarlier);
      await removed.stop();

      // Rotated, with the earlier value listed: both work.
      const rotating = await cx.startGateway({
        env: {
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
            session: storedHash(session.token, E2E_PEPPER),
            key: storedHash(key, E2E_PEPPER),
          });
        },
        { timeout: 10_000, interval: 100 },
      );
      await rotating.stop();

      // The earlier value removed again: both still work, because they
      // were used while it was listed.
      const after = await cx.startGateway();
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
    "with no pepper the gateway starts, warns once, and refuses every hashed token",
    async (cx) => {
      const upstream = await cx.upstream();
      await cx.seed({ ...withSecret, withApiKey: true });
      const session = await anotherSession(cx, "no-pepper");
      const key = oldKey("oc_");
      await storeOldKey(cx, "ws", key, { workspace: true });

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
                token: session.token,
              })
            ).status,
          ).toBe(407);
          expect(
            (await connectThroughProxy(gw.origin, upstream.authority, session))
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
      const gw = await cx.startGateway();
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
      const session = await anotherSession(cx, "logged", {
        pepper: E2E_PEPPER_EARLIER,
      });
      const key = oldKey("oc_");
      const orgKey = oldKey("oc_org_");
      const keyId = await storeOldKey(cx, "ws", key, { workspace: true });
      const orgKeyId = await storeOldKey(cx, "org", orgKey, {
        workspace: false,
      });
      const strangers = {
        session: newToken("oc_agent_"),
        managing: newToken("oc_key_"),
      };
      const unknownKey = oldKey("oc_");
      const gw = await cx.startGateway({
        env: {
          CREDENTIAL_PEPPER_SECRET_OLD: E2E_PEPPER_EARLIER,
          // Everything the gateway is willing to log.
          RUST_LOG: "debug",
        },
      });

      // Every path that handles a token: accepted, refused, wrong
      // secret, wrong family, on the proxy and on the browser routes.
      const wrongSecret = `oc_agent_${session.tokenId}_${strangers.session.secret}`;
      const proxyTokens = [
        session.token,
        wrongSecret,
        strangers.session.token,
        strangers.managing.token,
        key,
        cx.ids.sessionToken,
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
        session.token,
        strangers.managing.token,
      ];
      for (const token of browserTokens) {
        await me(gw.origin, token);
        await pending(gw.origin, token);
        await pending(gw.origin, token, cx.ids.vault);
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
          expect(logs).toContain(`"auth_method":"api_key:${cx.ids.vault}-key"`);
          expect(logs).toContain(
            `"auth_method":"org_api_key:${cx.ids.vault}-org-key"`,
          );
          // The token's id is the most a line says about it.
          expect(logs).toContain(session.tokenId);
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
        "the session's token": session.token,
        "the session token's secret": session.secret,
        "its hash": storedHash(session.token, E2E_PEPPER),
        "its earlier hash": storedHash(session.token, E2E_PEPPER_EARLIER),
        "the forged secret": strangers.session.secret,
        "the managing key's secret": strangers.managing.secret,
        "the old key": key.slice(3),
        "the old key's hash": storedHash(key, E2E_PEPPER),
        "the old organization key": orgKey.slice(7),
        "the old organization key's hash": storedHash(orgKey, E2E_PEPPER),
        "the unknown key": unknownKey.slice(3),
        "the fixture's key": cx.ids.apiKey.slice(3),
        "the fixture's key's hash": storedHash(cx.ids.apiKey, E2E_PEPPER),
        "the fixture's organization key": cx.ids.orgApiKey.slice(7),
        "the fixture's organization key's hash": storedHash(
          cx.ids.orgApiKey,
          E2E_PEPPER,
        ),
        "the scenario's session token": cx.ids.sessionToken,
        // A prefix of the key would let a reader narrow the key down.
        "the fixture's key's first 12 characters": cx.ids.apiKey.slice(0, 12),
        "the old key's first 12 characters": key.slice(0, 12),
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
