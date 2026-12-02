import { describe, expect } from "vitest";
import { hashPassword } from "better-auth/crypto";
import { createOnpremAuth } from "@onecli/api/lib/better-auth";

import { PERSON_SESSION, recordFetch, startApiApp } from "../src/api.js";
import { E2E_PEPPER, newToken, storedHash } from "../src/credentials.js";
import { addSecret, grantSecret } from "../src/fixtures.js";
import type { GatewayHandle } from "../src/gateway.js";
import { secretOwner } from "../src/owners.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The gateway's door for the api (`POST /internal/cache/invalidate`), through
 * the real binary, and the api's writes that use it.
 *
 * - Only the shared secret opens the door. A key, a session, an agent token,
 *   or the secret in the wrong place does not, and a refused call flushes
 *   nothing.
 * - A flush by workspace and a flush by organization really flush: the next
 *   request reads the database again, with no wait on a cache TTL.
 * - A write through the REAL api, signed in as a session and with each
 *   family of key, flushes at once, and no call the api makes to the gateway
 *   carries anything the caller sent. The audited update makes one call, to
 *   the door, and no stored key goes out.
 * - A gateway that refuses the api's secret gets no second call: the write
 *   stands, nothing is flushed, and no key is sent in the secret's place.
 *
 * Hermetic: the upstream is a local stub.
 */

// Built here, 40 characters (the gateway's floor is 32), so no key-shaped
// literal sits in the file.
const INTERNAL_SECRET = "e2e-door".repeat(5);
const BETTER_AUTH_SECRET = "e2e-better-auth-secret-e2e-better-auth-secret";
const PASSWORD = "correct horse battery staple";
const DOOR = "/internal/cache/invalidate";
// The older flush, by a vault's stored key. The api never calls it.
const KEYED = "/v1/cache/invalidate";

interface WorldOptions {
  readonly env: Readonly<Record<string, string>>;
}

const WITH_DOOR: WorldOptions = {
  env: { GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET },
};

/** The three things a caller with no secret of its own can put in the header. */
const NO_SECRET_HEADERS: readonly Record<string, string>[] = [
  {},
  { "x-gateway-secret": "" },
  { "x-gateway-secret": INTERNAL_SECRET },
];

const door = (
  origin: string,
  body: unknown,
  headers: Record<string, string> = { "x-gateway-secret": INTERNAL_SECRET },
) =>
  fetch(`${origin}${DOOR}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** A world where the agent is handed one secret, and a way to read which
 * value the gateway hands it right now. */
const world = async (cx: Cx, options: WorldOptions = WITH_DOOR) => {
  const upstream = await cx.upstream();
  await cx.seed({ withApiKey: true, withOrgApiKey: true });
  await addSecret(cx.db.prisma, cx.ids, {
    hostPattern: "127.0.0.1",
    headerName: "x-test-key",
    value: "value-0",
  });
  await grantSecret(cx.db.prisma, cx.ids);
  const gw = await cx.startGateway(options);
  const handed = async (): Promise<string | undefined> => {
    const before = upstream.requests().length;
    const res = await throughProxy(gw.origin, {
      url: upstream.url("/v1/models"),
      token: cx.ids.agentToken,
    });
    expect(res.status).toBe(200);
    return (await upstream.waitForRequests(before + 1))[before]?.header(
      "x-test-key",
    );
  };
  return { gw, handed, secretId: `${cx.ids.workspace}-sec-late` };
};

/** Change the secret's value behind the gateway's back (no flush). */
const rewrite = async (cx: Cx, secretId: string, value: string) => {
  const { cryptoService } = await import("@onecli/api/lib/crypto");
  await cx.db.prisma.secret.update({
    where: { id: secretId },
    data: {
      // Sealed for the row it sits in, or the gateway refuses the value.
      encryptedValue: await cryptoService.encrypt(
        value,
        secretOwner(cx.ids.org, secretId),
      ),
    },
  });
};

const signIn = async (cx: Cx): Promise<string> => {
  const auth = createOnpremAuth({
    prisma: cx.db.prisma,
    secret: BETTER_AUTH_SECRET,
    baseURL: "http://127.0.0.1:10256",
  });
  const user = await cx.db.prisma.user.findUniqueOrThrow({
    where: { id: cx.ids.user },
  });
  await cx.db.prisma.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: await hashPassword(PASSWORD),
    },
  });
  const response = await auth.api.signInEmail({
    body: { email: user.email, password: PASSWORD },
    asResponse: true,
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
};

describe("the gateway's door for the api", () => {
  scenario("only the shared secret opens it", async (cx) => {
    const { gw, handed, secretId } = await world(cx, {
      env: {
        GATEWAY_INTERNAL_SECRET: INTERNAL_SECRET,
        BETTER_AUTH_SECRET,
      },
    });
    expect(await handed()).toBe("value-0");
    await rewrite(cx, secretId, "value-1");

    const cookie = await signIn(cx);
    // The session and both keys are real: each opens the old flush route's
    // kind of door. None of them is the api.
    const me = await fetch(`${gw.origin}/me`, { headers: { cookie } });
    expect(me.status).toBe(200);

    const body = { workspaceIds: [cx.ids.workspace] };
    const refused: Record<string, Record<string, string>> = {
      "no credential": {},
      "a wrong secret": { "x-gateway-secret": `${INTERNAL_SECRET}x` },
      "a prefix of the secret": {
        "x-gateway-secret": INTERNAL_SECRET.slice(0, -1),
      },
      "an empty secret": { "x-gateway-secret": "" },
      "the secret as a bearer": { authorization: `Bearer ${INTERNAL_SECRET}` },
      "a workspace key": { authorization: `Bearer ${cx.ids.apiKey}` },
      "an organization key": { authorization: `Bearer ${cx.ids.orgApiKey}` },
      "an agent token": { authorization: `Bearer ${cx.ids.agentToken}` },
      "a session": { cookie, "x-workspace-id": cx.ids.workspace },
    };
    for (const [who, headers] of Object.entries(refused)) {
      const res = await door(gw.origin, body, headers);
      expect(res.status, who).toBe(401);
      expect(await res.text(), who).not.toContain(INTERNAL_SECRET);
    }
    // Nothing was flushed by any refused call.
    expect(await handed()).toBe("value-0");

    // The refusals are logged, and no log line holds the secret or a key.
    const logs = gw.logs();
    expect(logs).toContain("internal auth: refused");
    expect(logs).not.toContain(INTERNAL_SECRET);
    expect(logs).not.toContain(cx.ids.apiKey);
    expect(logs).not.toContain(cx.ids.orgApiKey);

    // The secret opens it.
    const ok = await door(gw.origin, body);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ invalidated: 1 });
    expect(await handed()).toBe("value-1");
  });

  scenario("is shut when the gateway has no secret", async (cx) => {
    const { gw, handed, secretId } = await world(cx, { env: {} });
    expect(await handed()).toBe("value-0");
    await rewrite(cx, secretId, "value-1");
    const body = { workspaceIds: [cx.ids.workspace] };
    for (const headers of NO_SECRET_HEADERS) {
      expect((await door(gw.origin, body, headers)).status).toBe(401);
    }
    expect(await handed()).toBe("value-0");

    // A secret set to nothing is no secret: an empty header does not match
    // it, and neither does anything else.
    for (const blank of ["", "   "]) {
      const other = await cx.startGateway({
        env: { GATEWAY_INTERNAL_SECRET: blank },
      });
      for (const headers of NO_SECRET_HEADERS) {
        expect((await door(other.origin, body, headers)).status).toBe(401);
      }
    }

    // A secret under 32 characters is no secret either: the door stays shut
    // even for a caller who presents that exact value, and the gateway says
    // why once at start, without the value or its length.
    const short = "hand-typed-secret-31-characters";
    expect(short).toHaveLength(31);
    const shut = await cx.startGateway({
      env: { GATEWAY_INTERNAL_SECRET: short },
    });
    const refusedShort = await door(shut.origin, body, {
      "x-gateway-secret": short,
    });
    expect(refusedShort.status).toBe(401);
    const shutLogs = shut.logs();
    expect(shutLogs).toContain(
      "GATEWAY_INTERNAL_SECRET is shorter than 32 characters",
    );
    expect(shutLogs).not.toContain(short);
    expect(shutLogs).not.toContain("hand-typed");

    // One character more opens it, and that gateway has nothing to warn of.
    const enough = `${short}1`;
    const open = await cx.startGateway({
      env: { GATEWAY_INTERNAL_SECRET: enough },
    });
    const accepted = await door(open.origin, body, {
      "x-gateway-secret": enough,
    });
    expect(accepted.status).toBe(200);
    // (The pepper's own start line also says "shorter than 32 characters",
    // so the setting is named here.)
    const SHORT_LINE = "GATEWAY_INTERNAL_SECRET is shorter than";
    expect(open.logs()).not.toContain(SHORT_LINE);
    expect(gw.logs()).not.toContain(SHORT_LINE);
  });

  scenario("refuses a body it cannot read as one scope", async (cx) => {
    const { gw, handed, secretId } = await world(cx);
    expect(await handed()).toBe("value-0");
    await rewrite(cx, secretId, "value-1");

    const bad: Record<string, unknown> = {
      "not json": "{",
      "nothing named": {},
      "an empty list": { workspaceIds: [] },
      "both scopes": {
        workspaceIds: [cx.ids.workspace],
        organizationId: cx.ids.org,
      },
      "a misnamed field": { workspaceId: cx.ids.workspace },
      "an extra field": { workspaceIds: [cx.ids.workspace], all: true },
      "a blank id": { workspaceIds: [cx.ids.workspace, " "] },
      "a blank organization": { organizationId: "" },
      "an id too long": { workspaceIds: ["w".repeat(201)] },
      "too many ids": {
        workspaceIds: Array.from({ length: 501 }, (_, i) => `w${i}`),
      },
      "a list that is not strings": { workspaceIds: [1] },
    };
    for (const [what, body] of Object.entries(bad)) {
      const res = await door(gw.origin, body);
      // Soft: every bad body is reported, not only the first.
      expect.soft(res.status, what).toBe(400);
      expect.soft(await res.json(), what).toMatchObject({
        error: { code: "INVALID_BODY", details: [] },
      });
    }
    // A refused body flushed nothing, the one with a real id in it included.
    expect(await handed()).toBe("value-0");

    // The limits themselves are accepted.
    const atLimit = await door(gw.origin, {
      workspaceIds: Array.from({ length: 500 }, (_, i) => `w${i}`),
    });
    expect(atLimit.status).toBe(200);
    // None of those exists: nothing of them to flush.
    expect(await atLimit.json()).toEqual({ invalidated: 0 });
    expect(await handed()).toBe("value-0");
  });

  scenario("flushes the workspaces it names and no other", async (cx) => {
    const { gw, handed, secretId } = await world(cx);
    expect(await handed()).toBe("value-0");
    await rewrite(cx, secretId, "value-1");
    // Still cached.
    expect(await handed()).toBe("value-0");

    // Another workspace, and one that does not exist: not this one.
    const other = `${cx.ids.workspace}-other`;
    await cx.db.prisma.workspace.create({
      data: { id: other, name: other, organizationId: cx.ids.org },
    });
    const miss = await door(gw.origin, { workspaceIds: [other, "no-such"] });
    expect(await miss.json()).toEqual({ invalidated: 1 });
    expect(await handed()).toBe("value-0");

    const hit = await door(gw.origin, { workspaceIds: [cx.ids.workspace] });
    expect(hit.status).toBe(200);
    expect(await hit.json()).toEqual({ invalidated: 1 });
    expect(await handed()).toBe("value-1");
  });

  scenario("flushes every workspace of an organization", async (cx) => {
    const { gw, handed, secretId } = await world(cx);
    const other = `${cx.ids.workspace}-other`;
    await cx.db.prisma.workspace.create({
      data: { id: other, name: other, organizationId: cx.ids.org },
    });
    expect(await handed()).toBe("value-0");
    await rewrite(cx, secretId, "value-1");
    expect(await handed()).toBe("value-0");

    // Another organization's flush leaves this one cached.
    const foreign = await door(gw.origin, { organizationId: "no-such-org" });
    expect(await foreign.json()).toEqual({ invalidated: 0 });
    expect(await handed()).toBe("value-0");

    const hit = await door(gw.origin, { organizationId: cx.ids.org });
    expect(hit.status).toBe(200);
    expect(await hit.json()).toEqual({ invalidated: 2 });
    expect(await handed()).toBe("value-1");
  });

  scenario("is not opened to a browser on another origin", async (cx) => {
    const { gw } = await world(cx);
    const preflight = await fetch(`${gw.origin}${DOOR}`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:10254",
        "access-control-request-method": "POST",
        "access-control-request-headers": "x-gateway-secret,content-type",
      },
    });
    // No permission to send the header: the browser stops there.
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
    expect(preflight.headers.get("access-control-allow-headers")).toBeNull();
    // The keyed route, for contrast, does answer a browser's preflight.
    const old = await fetch(`${gw.origin}/v1/cache/invalidate`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:10254",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization",
      },
    });
    expect(old.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:10254",
    );
  });
});

/**
 * The real api in this process, on the scenario's database, told where the
 * gateway is. Every call it makes with `fetch` is recorded with its headers.
 */
const realApi = async (cx: Cx, gw: GatewayHandle, internalSecret: string) => {
  const { app, restore } = await startApiApp(cx, gw, { internalSecret });
  const recorder = recordFetch();
  return {
    app,
    outgoing: recorder.calls,
    close: async () => {
      recorder.stop();
      await restore();
    },
  };
};

describe("a write through the api flushes the gateway at once", () => {
  scenario(
    "with a session and with each family of key, and nothing of the caller is sent",
    async (cx) => {
      const { gw, handed, secretId } = await world(cx);
      // A managing key, made the way the api makes one.
      const managing = newToken("oc_key_");
      await cx.db.prisma.managingKey.create({
        data: {
          id: `${cx.ids.workspace}-mk`,
          organizationId: cx.ids.org,
          userId: cx.ids.user,
          tokenId: managing.tokenId,
          secretHash: storedHash(managing.token, E2E_PEPPER),
          name: "e2e",
          permissions: ["manage"],
          createdVia: "api",
        },
      });

      const api = await realApi(cx, gw, INTERNAL_SECRET);
      try {
        const scope = {
          "x-workspace-id": cx.ids.workspace,
          "x-organization-id": cx.ids.org,
        };
        const callers: Record<string, Record<string, string>> = {
          "a session": { authorization: PERSON_SESSION, ...scope },
          "a workspace key": { authorization: `Bearer ${cx.ids.apiKey}` },
          "an organization key": {
            authorization: `Bearer ${cx.ids.orgApiKey}`,
            ...scope,
          },
          "a managing key": {
            authorization: `Bearer ${managing.token}`,
            ...scope,
          },
        };

        expect(await handed()).toBe("value-0");
        let n = 0;
        for (const [who, headers] of Object.entries(callers)) {
          n += 1;
          const value = `value-${n}`;
          const sent = api.outgoing.length;
          const res = await api.app.request(`/v1/secrets/${secretId}`, {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              cookie: "better-auth.session_token=the-callers-cookie",
              ...headers,
            },
            body: JSON.stringify({ value }),
          });
          expect(res.status, who).toBe(200);
          // The response is back, so the flush has landed: the agent's very
          // next request is handed the new value.
          expect(await handed(), who).toBe(value);

          // One call left the api, whoever the caller is: the audited
          // update's flush, to the door.
          const calls = api.outgoing.slice(sent);
          expect(
            calls.map((c) => c.url),
            who,
          ).toEqual([`${gw.origin}${DOOR}`]);
        }

        // Every call the api made, read whole. Nothing a caller sent is in
        // any of them, and neither is the vault's stored key.
        expect(api.outgoing).toHaveLength(4);
        const callerOnly = [
          PERSON_SESSION,
          cx.ids.orgApiKey,
          managing.token,
          managing.secret,
          "the-callers-cookie",
        ];
        const doorCalls = api.outgoing.filter((c) => c.url.endsWith(DOOR));
        const keyedCalls = api.outgoing.filter((c) => c.url.endsWith(KEYED));
        expect(doorCalls).toHaveLength(4);
        expect(keyedCalls).toHaveLength(0);
        for (const call of doorCalls) {
          expect(Object.keys(call.headers).sort()).toEqual([
            "content-type",
            "x-gateway-secret",
          ]);
          expect(call.headers["x-gateway-secret"]).toBe(INTERNAL_SECRET);
          const whole = JSON.stringify(call);
          for (const value of [...callerOnly, cx.ids.apiKey]) {
            expect(whole).not.toContain(value);
          }
        }

        // The gateway saw four flushes, all through the door, none by a
        // key. Its log holds no key, session or secret.
        const logs = gw.logs();
        const flushes = logs
          .split("\n")
          .filter((line) => line.includes('"message":"cache invalidated"'));
        expect(flushes).toHaveLength(4);
        expect(
          flushes.filter((l) => l.includes('"auth_method":"internal"')),
        ).toHaveLength(4);
        // A keyed flush is labelled `api_key:<the key's row id>`.
        expect(
          flushes.filter((l) => l.includes('"auth_method":"api_key:')),
        ).toHaveLength(0);
        for (const value of [...callerOnly, cx.ids.apiKey, INTERNAL_SECRET]) {
          expect(logs).not.toContain(value);
        }
      } finally {
        await api.close();
      }
    },
  );

  scenario(
    "sends no key when the gateway refuses the api's secret: the write stands and nothing is flushed",
    async (cx) => {
      const { gw, handed, secretId } = await world(cx);
      // The api holds another secret than the gateway's.
      const api = await realApi(cx, gw, "another-secret-0123456789abcdefghij");
      try {
        expect(await handed()).toBe("value-0");
        const res = await api.app.request(`/v1/secrets/${secretId}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            authorization: PERSON_SESSION,
            "x-workspace-id": cx.ids.workspace,
            "x-organization-id": cx.ids.org,
          },
          body: JSON.stringify({ value: "value-1" }),
        });
        // A flush that does not land never fails the write.
        expect(res.status).toBe(200);

        // One call left the api: the door, which refused it. There is no
        // second way, so the vault's stored key went nowhere, and neither
        // did the session.
        expect(api.outgoing.map((c) => c.url)).toEqual([`${gw.origin}${DOOR}`]);
        expect(Object.keys(api.outgoing[0]?.headers ?? {}).sort()).toEqual([
          "content-type",
          "x-gateway-secret",
        ]);
        const sent = JSON.stringify(api.outgoing);
        expect(sent).not.toContain(PERSON_SESSION);
        expect(sent).not.toContain(cx.ids.apiKey);

        // Nothing was flushed: the gateway refused the call, and the agent
        // is still handed what the gateway cached.
        const logs = gw.logs();
        expect(logs).toContain("internal auth: refused");
        expect(
          logs
            .split("\n")
            .filter((line) => line.includes('"message":"cache invalidated"')),
        ).toHaveLength(0);
        expect(await handed()).toBe("value-0");

        // Positive control: the write did reach the database. One flush
        // with the gateway's own secret, and the agent is handed the new
        // value. Only the flush was missing.
        const flushed = await door(gw.origin, {
          workspaceIds: [cx.ids.workspace],
        });
        expect(flushed.status).toBe(200);
        expect(await flushed.json()).toEqual({ invalidated: 1 });
        expect(await handed()).toBe("value-1");
      } finally {
        await api.close();
      }
    },
  );

  scenario(
    "a value replaced through /v2 is the one the agent's very next request carries",
    async (cx) => {
      const { gw, handed, secretId } = await world(cx);
      const api = await realApi(cx, gw, INTERNAL_SECRET);
      try {
        expect(await handed()).toBe("value-0");
        const { currentVersion } = await cx.db.prisma.secret.findUniqueOrThrow({
          where: { id: secretId },
          select: { currentVersion: true },
        });
        const sent = api.outgoing.length;
        const res = await api.app.request(`/v2/items/${secretId}/value`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            authorization: PERSON_SESSION,
            "x-organization-id": cx.ids.org,
            "if-match": `"${String(currentVersion)}"`,
          },
          body: JSON.stringify({ value: "value-replaced" }),
        });
        expect(res.status).toBe(200);
        expect(await res.text()).not.toContain("value-replaced");
        // The response is back, so the flush has landed: no TTL wait.
        expect(await handed()).toBe("value-replaced");
        // Only door calls left the api (withAudit flushes by the vault and
        // by the organization), and none carries the value.
        const calls = api.outgoing.slice(sent);
        expect(calls.map((c) => c.url)).toEqual([
          `${gw.origin}${DOOR}`,
          `${gw.origin}${DOOR}`,
        ]);
        expect(calls.map((c) => c.body).sort()).toEqual(
          [
            JSON.stringify({ workspaceIds: [cx.ids.workspace] }),
            JSON.stringify({ organizationId: cx.ids.org }),
          ].sort(),
        );
        expect(JSON.stringify(calls)).not.toContain("value-replaced");
        expect(gw.logs()).not.toContain("value-replaced");
      } finally {
        await api.close();
      }
    },
  );
});
