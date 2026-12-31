import { createServer, type Server } from "node:http";

import { request } from "undici";
import { describe, expect } from "vitest";

import { DOOR_SECRET } from "../src/api.js";
import { permitSecret } from "../src/fixtures.js";
import { throughMitm } from "../src/mitm.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { PEPPER } from "../src/session.js";

/**
 * A secret manager (a source) unpaired or paired again must reach EVERY
 * gateway instance.
 *
 * A deployment may run several gateway instances over one database. The
 * pair or unpair call lands on one of them; an agent session's calls land on any
 * of them. These scenarios run two real gateway processes over the same
 * database and Redis, pair or unpair the source through gateway A, and
 * assert on what gateway B injects — the only place the property is
 * observable from outside.
 *
 * 1Password is the provider driven here because its vendor surface is the
 * gateway's own internal HTTP hop (`INTERNAL_API_URL`), which a stub can
 * answer. Bitwarden's is Bitwarden's own servers, and what they answer is
 * sealed with a key from the access token; its session lifecycle is covered by
 * the `external-source` crate's tests, against a stub that seals as they do.
 */

const OP_REF = "op://E2E/Item/credential";
const HEADER = "x-test-key";

/** The value the stub resolves for a given service-account token. Distinct per
 * token, so an injected header names the token that produced it. */
const valueFor = (token: string): string => `resolved-with-${token}`;

interface StubOnePassword {
  readonly url: string;
  /** Every token the gateways resolved a reference with, in arrival order. */
  readonly resolvedWith: string[];
  /** How many top-level listings the gateways asked for. */
  readonly listings: () => number;
  close(): Promise<void>;
}

/** The `token` a 1Password-service request carries, or `""` when the body is
 * missing or malformed. Narrowed by inspection, never by assertion. */
const tokenOf = (raw: string): string => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw === "" ? "{}" : raw);
  } catch {
    return "";
  }
  if (typeof parsed !== "object" || parsed === null || !("token" in parsed)) {
    return "";
  }
  return typeof parsed.token === "string" ? parsed.token : "";
};

/** A token the stub answers 429 for on every route, as the API does when
 * 1Password limits the account's rate. */
const RATE_LIMITED_TOKEN = "rate-limited";

/** Stands in for the api's internal 1Password SDK service: validates any
 * token and resolves every reference to a value derived from the token. */
const startStubOnePassword = (): Promise<StubOnePassword> =>
  new Promise((resolve, reject) => {
    const resolvedWith: string[] = [];
    let listings = 0;
    const server: Server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => (raw += chunk));
      req.on("end", () => {
        const token = tokenOf(raw);
        res.setHeader("content-type", "application/json");
        if (token === RATE_LIMITED_TOKEN) {
          res.statusCode = 429;
          res.end(JSON.stringify({ error: { message: "rate limited" } }));
          return;
        }
        if (req.url === "/v1/internal/onepassword/validate") {
          res.end(JSON.stringify({ valid: true }));
          return;
        }
        if (req.url === "/v1/internal/onepassword/list-vaults") {
          listings += 1;
          res.end(JSON.stringify({ vaults: [{ id: "v1", title: "E2E" }] }));
          return;
        }
        if (req.url === "/v1/internal/onepassword/resolve") {
          resolvedWith.push(token);
          res.end(JSON.stringify({ value: valueFor(token) }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { message: "not stubbed" } }));
      });
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("1Password stub: no TCP address after listen"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${String(address.port)}`,
        resolvedWith,
        listings: () => listings,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });

/** A key of the vault whose value is a live 1Password reference, on the
 * scenario's session's list: a generic key on `HEADER`, or an OpenAI key.
 * Answers its id. */
const seedOnePasswordSecret = async (
  cx: Cx,
  type: "generic" | "openai" = "generic",
): Promise<string> => {
  const id = `${cx.ids.vault}-sec-op`;
  await cx.db.prisma.secret.create({
    data: {
      id,
      name: id,
      type,
      scope: "workspace",
      workspaceId: cx.ids.vault,
      organizationId: cx.ids.org,
      valueSource: "onepassword",
      sourceRef: OP_REF,
      opRef: OP_REF,
      encryptedValue: null,
      hostPattern: "127.0.0.1",
      ...(type === "generic"
        ? { injectionConfig: { headerName: HEADER } }
        : // The suite's stubs are plain http, as its seeded keys allow.
          { allowPlainHttp: true }),
    },
  });
  await permitSecret(cx.db.prisma, cx.ids, id);
  return id;
};

/** A call to the gateway's sources door, as the API makes it. */
const sourceCall = (
  gatewayOrigin: string,
  cx: Cx,
  call: "connect" | "disconnect" | "status" | "entries" | "check",
  extra: Record<string, unknown> = {},
): Promise<Response> =>
  fetch(`${gatewayOrigin}/internal/sources/${call}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-gateway-secret": DOOR_SECRET,
    },
    body: JSON.stringify({
      organizationId: cx.ids.org,
      vaultId: cx.ids.vault,
      provider: "onepassword",
      ...extra,
    }),
  });

const connectWith = (gatewayOrigin: string, cx: Cx, token: string) =>
  sourceCall(gatewayOrigin, cx, "connect", {
    params: { serviceAccountToken: token },
  });

describe("pairing and unpairing a source flush the vault at the gateway", () => {
  // A connect and a disconnect flush the vault at the gateway that took
  // them. This scene sends no other flush.
  scenario(
    "a call that went out without the source carries it right after a pair, and loses it right after an unpair",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        const upstream = await cx.upstreamTls();
        await cx.seed({ withApiKey: true });
        await seedOnePasswordSecret(cx);
        const gw = await cx.startGateway({
          env: {
            INTERNAL_API_URL: stub.url,
            GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
          },
        });
        const call = () =>
          throughMitm(gw.origin, {
            authority: upstream.authority,
            path: "/v1/models",
            token: cx.ids.sessionToken,
            caPath: gw.caPath,
          });

        // Before the pair: the gateway resolves this host for the session
        // with no source to read from, and keeps that answer.
        expect((await call()).status).toBe(200);
        const [unpaired] = await upstream.waitForRequests(1);
        expect(unpaired?.header(HEADER)).toBe(undefined);

        expect((await connectWith(gw.origin, cx, "token-one")).status).toBe(
          200,
        );
        expect((await call()).status).toBe(200);
        const paired = await upstream.waitForRequests(2);
        expect(paired[1]?.header(HEADER)).toBe(valueFor("token-one"));

        expect((await sourceCall(gw.origin, cx, "disconnect")).status).toBe(
          200,
        );
        expect((await call()).status).toBe(200);
        const after = await upstream.waitForRequests(3);
        expect(after[2]?.header(HEADER)).toBe(undefined);
      } finally {
        await stub.close();
      }
    },
  );
});

describe("a source paired or unpaired across gateway instances", () => {
  /** Two gateways over one database + Redis, both pointed at the stub. */
  const twoGateways = async (
    cx: Cx,
    stub: StubOnePassword,
    extraEnv: Readonly<Record<string, string>> = {},
  ) => {
    const env = {
      INTERNAL_API_URL: stub.url,
      GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
      ...extraEnv,
    };
    const a = await cx.startGateway({ env });
    const b = await cx.startGateway({ env });
    return { a, b };
  };

  // The revocation rides the shared database alone, no Redis. A self-host
  // without Redis runs in-memory stores, so each gateway's connect cache is
  // its own: only the row-generation check can carry an unpair across
  // instances there.
  scenario(
    "an unpair reaches the other gateway without Redis (in-memory self-host)",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        const upstream = await cx.upstreamTls();
        await cx.seed({ withApiKey: true });
        await seedOnePasswordSecret(cx);
        const { a, b } = await twoGateways(cx, stub, {
          SHARED_STORE_URL: "",
        });
        const throughB = () =>
          throughMitm(b.origin, {
            authority: upstream.authority,
            path: "/v1/models",
            token: cx.ids.sessionToken,
            caPath: b.caPath,
          });

        expect((await connectWith(a.origin, cx, "token-one")).status).toBe(200);
        expect((await throughB()).status).toBe(200);
        const [before] = await upstream.waitForRequests(1);
        expect(before?.header(HEADER)).toBe(valueFor("token-one"));

        expect((await sourceCall(a.origin, cx, "disconnect")).status).toBe(200);
        // B's own in-memory connect cache still holds the resolution from
        // above — A's flush cannot reach it without a shared store. Bust it
        // through B the way the dashboard does after a credential change, so
        // what is asserted is B's own pairing with the source, not its connect
        // cache.
        expect(
          (
            await fetch(`${b.origin}/v1/cache/invalidate`, {
              method: "POST",
              headers: { authorization: `Bearer ${cx.ids.apiKey}` },
            })
          ).status,
        ).toBe(200);
        const resolvesAtUnpair = stub.resolvedWith.length;

        expect((await throughB()).status).toBe(200);
        const seen = await upstream.waitForRequests(2);
        expect(seen[1]?.header(HEADER)).toBe(undefined);
        expect(stub.resolvedWith.slice(resolvesAtUnpair)).toEqual([]);
      } finally {
        await stub.close();
      }
    },
  );
});

describe("the sources door", () => {
  scenario(
    "connects, reports, browses and checks a reference without ever showing a value",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        await cx.seed({});
        const gw = await cx.startGateway({
          env: {
            INTERNAL_API_URL: stub.url,
            GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
          },
        });

        const before = await sourceCall(gw.origin, cx, "status");
        expect(await before.json()).toEqual({
          connected: false,
          problem: "not_connected",
        });

        const connected = await connectWith(gw.origin, cx, "token-one");
        expect(connected.status).toBe(200);
        expect(await connected.text()).not.toContain("token-one");

        const status = await sourceCall(gw.origin, cx, "status");
        expect(await status.json()).toMatchObject({ connected: true });

        const entries = await sourceCall(gw.origin, cx, "entries");
        expect(entries.status).toBe(200);
        expect(await entries.json()).toMatchObject({
          entries: [{ id: "v1", name: "E2E" }],
        });
        // Asked again (the next page, the next keystroke): kept, not listed again.
        expect((await sourceCall(gw.origin, cx, "entries")).status).toBe(200);
        expect(stub.listings()).toBe(1);

        const check = await sourceCall(gw.origin, cx, "check", {
          ref: OP_REF,
        });
        const checked = await check.text();
        expect(JSON.parse(checked)).toEqual({ result: "found" });
        expect(checked).not.toContain(valueFor("token-one"));

        // Another organization's caller learns nothing of the vault.
        const foreign = await fetch(`${gw.origin}/internal/sources/status`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-gateway-secret": DOOR_SECRET,
          },
          body: JSON.stringify({
            organizationId: `${cx.ids.org}-other`,
            vaultId: cx.ids.vault,
            provider: "onepassword",
          }),
        });
        expect(foreign.status).toBe(404);

        const gone = await sourceCall(gw.origin, cx, "disconnect");
        expect(await gone.json()).toEqual({ disconnected: true });
      } finally {
        await stub.close();
      }
    },
  );
});

describe("a limited rate at the source", () => {
  scenario(
    "a connect whose token check is rate limited answers 429, not a refused token, and stores nothing",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        await cx.seed({});
        const gw = await cx.startGateway({
          env: {
            INTERNAL_API_URL: stub.url,
            GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
          },
        });
        const limited = await connectWith(gw.origin, cx, RATE_LIMITED_TOKEN);
        expect(limited.status).toBe(429);
        expect(await limited.json()).toMatchObject({
          error: { code: "RATE_LIMITED" },
        });
        const status = await sourceCall(gw.origin, cx, "status");
        expect(await status.json()).toEqual({
          connected: false,
          problem: "not_connected",
        });
      } finally {
        await stub.close();
      }
    },
  );
});

describe("an LLM key from a source that a request names", () => {
  /** The first OpenAI key, pasted. The one from 1Password (`-sec-op`)
   * ranks after it (the higher id), so it is read only for a request that
   * names it. */
  const FIRST = "sk-e2e-first";

  /** The two keys, the source paired, and a gateway: the source key's id
   * and the gateway's origin. */
  const twoKeys = async (cx: Cx, stub: StubOnePassword) => {
    await cx.seed({
      permitAll: true,
      secrets: [{ type: "openai", hostPattern: "127.0.0.1", value: FIRST }],
    });
    const named = await seedOnePasswordSecret(cx, "openai");
    const gw = await cx.startGateway({
      env: {
        INTERNAL_API_URL: stub.url,
        GATEWAY_INTERNAL_SECRET: DOOR_SECRET,
        ...PEPPER,
      },
    });
    expect((await connectWith(gw.origin, cx, "token-one")).status).toBe(200);
    return { named, origin: gw.origin };
  };

  scenario(
    "a request through the proxy that names it, by header or by username, goes with its value",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        const upstream = await cx.upstream();
        const { named, origin } = await twoKeys(cx, stub);
        const call = (pin: { user?: string; header?: string }) =>
          throughProxy(origin, {
            url: upstream.url("/v1/chat/completions"),
            token: cx.ids.sessionToken,
            ...(pin.user === undefined ? {} : { user: pin.user }),
            headers:
              pin.header === undefined
                ? {}
                : { "x-onecli-service-id": pin.header },
          });

        // Naming no key: the first goes on, and the source is not asked.
        expect((await call({})).status).toBe(200);
        expect(stub.resolvedWith).toEqual([]);
        // The answer cached above left the source's key unread: a request
        // that names it reads it, as does the next, by its username.
        expect((await call({ header: named })).status).toBe(200);
        expect((await call({ user: `service-${named}` })).status).toBe(200);
        const seen = await upstream.waitForRequests(3);
        expect(seen.map((r) => r.header("authorization"))).toEqual([
          `Bearer ${FIRST}`,
          `Bearer ${valueFor("token-one")}`,
          `Bearer ${valueFor("token-one")}`,
        ]);
      } finally {
        await stub.close();
      }
    },
  );

  scenario(
    "a request on the address form that names it goes with its value",
    async (cx) => {
      const stub = await startStubOnePassword();
      try {
        const upstream = await cx.upstreamTls();
        const { named, origin } = await twoKeys(cx, stub);
        const call = async (headers: Record<string, string>) => {
          const res = await request(
            `${origin}/r/${upstream.authority}/v1/chat/completions`,
            {
              headers: {
                authorization: `Bearer ${cx.ids.sessionToken}`,
                ...headers,
              },
            },
          );
          await res.body.text();
          return res.statusCode;
        };

        expect(await call({})).toBe(200);
        expect(stub.resolvedWith).toEqual([]);
        expect(await call({ "x-onecli-service-id": named })).toBe(200);
        const seen = await upstream.waitForRequests(2);
        expect(seen.map((r) => r.header("authorization"))).toEqual([
          `Bearer ${FIRST}`,
          `Bearer ${valueFor("token-one")}`,
        ]);
      } finally {
        await stub.close();
      }
    },
  );
});
