import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// The self-hosted identity layer, built here directly with `createOnpremAuth`,
// which reads no edition setting. So this file pins none and runs in every
// lane of the suite.

// This suite signs up several people to prove the identity library itself,
// so it runs as a build with a team (an access check installed). One person
// on a build without one is proven in one-person.pg.test.ts.
vi.mock("./build-features", () => ({
  buildFeaturesOn: () => true,
  markBuildFeaturesOn: () => undefined,
}));

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import {
  BETTER_AUTH_BASE_PATH,
  PROVIDER_TOKEN_PATHS,
} from "./better-auth-contract";

/**
 * A provider's sign-in tokens are not stored and not handed back, proved on
 * the real library over real PostgreSQL.
 *
 * The provider is the only stand-in: its token endpoint is answered here, with
 * tokens this file can recognise. Everything else is the library's own code,
 * through the same `handler` the server mounts: the redirect, the state check,
 * the callback, the account row.
 *
 * Env-gated like the other proof suites; see pg-proof.ts.
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Auth = ReturnType<typeof import("./better-auth").createOnpremAuth>;

const SECRET = "pg-proof-provider-tokens-secret-pg-proof-provider";
const BASE_URL = "http://127.0.0.1:10256";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const PASSWORD = "correct horse battery staple";

const GOOGLE_EMAIL = "provider-tokens-google@example.invalid";
const LINK_EMAIL = "provider-tokens-link@example.invalid";
const EMAILS = [GOOGLE_EMAIL, LINK_EMAIL];

/** Recognisable, so a stored copy cannot be mistaken for anything else. */
const ACCESS = "proof-access-token-must-not-be-stored";
const REFRESH = "proof-refresh-token-must-not-be-stored";

let db: Db;
let auth: Auth;

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

/** An id token as the provider's token endpoint returns it. */
const idTokenFor = (sub: string, email: string): string =>
  [
    base64url({ alg: "RS256", kid: "proof", typ: "JWT" }),
    base64url({
      iss: "https://accounts.google.com",
      sub,
      email,
      email_verified: true,
      name: "Provider Tokens",
    }),
    "signature",
  ].join(".");

/** Answers the provider's token endpoint; anything else is a test bug. */
const stubProvider = (sub: string, email: string) => {
  const idToken = idTokenFor(sub, email);
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      calls.push(url);
      if (url !== TOKEN_ENDPOINT) {
        throw new Error(`unexpected outbound call in a proof suite: ${url}`);
      }
      return Response.json({
        access_token: ACCESS,
        refresh_token: REFRESH,
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 3600,
        scope: "openid email profile",
      });
    }),
  );
  return { idToken, calls };
};

/** The cookies a browser would hold, across several responses. */
const cookieJar = () => {
  const cookies = new Map<string, string>();
  return {
    take: (response: Response) => {
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(";")[0] ?? "";
        const at = pair.indexOf("=");
        const name = pair.slice(0, at);
        const value = pair.slice(at + 1);
        if (/max-age=0/i.test(line) || value === "") cookies.delete(name);
        else cookies.set(name, value);
      }
    },
    header: () =>
      [...cookies.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    has: (name: string) => cookies.has(name),
  };
};

type Jar = ReturnType<typeof cookieJar>;

const call = async (
  jar: Jar,
  method: "GET" | "POST",
  path: string,
  body?: object,
): Promise<Response> => {
  const headers = new Headers({ origin: BASE_URL });
  const cookie = jar.header();
  if (cookie) headers.set("cookie", cookie);
  if (body) headers.set("content-type", "application/json");
  const response = await auth.handler(
    new Request(`${BASE_URL}${BETTER_AUTH_BASE_PATH}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
  jar.take(response);
  return response;
};

/**
 * One whole trip through the provider: start (sign-in or link), then the
 * callback the provider would send the browser back to.
 */
const throughProvider = async (
  jar: Jar,
  start: "/sign-in/social" | "/link-social",
) => {
  const started = await call(jar, "POST", start, {
    provider: "google",
    callbackURL: "/",
  });
  expect(started.status).toBe(200);
  const { url } = (await started.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  expect(state).toBeTruthy();
  return call(
    jar,
    "GET",
    `/callback/google?code=proof-code&state=${encodeURIComponent(state ?? "")}`,
  );
};

const SESSION_COOKIE = "better-auth.session_token";

const accountsOf = async (email: string) => {
  const user = await db.user.findUniqueOrThrow({ where: { email } });
  return db.account.findMany({
    where: { userId: user.id },
    orderBy: { createdAt: "asc" },
  });
};

/** No column of the row, as stored, carries any of the three tokens. */
const expectNoTokenStored = async (idToken: string) => {
  const rows = await db.$queryRaw<{ row: string }[]>`
    SELECT row_to_json(a)::text AS row FROM accounts a
    WHERE a.user_id IN (
      SELECT id FROM users WHERE email IN (${GOOGLE_EMAIL}, ${LINK_EMAIL})
    )`;
  expect(rows.length).toBeGreaterThan(0);
  for (const { row } of rows) {
    expect(row).not.toContain(ACCESS);
    expect(row).not.toContain(REFRESH);
    expect(row).not.toContain(idToken);
  }
};

const cleanup = async () => {
  const users = await db.user.findMany({ where: { email: { in: EMAILS } } });
  const ids = users.map((u) => u.id);
  if (ids.length === 0) return;
  await db.session.deleteMany({ where: { userId: { in: ids } } });
  await db.account.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
};

describe.skipIf(!PROOF_URL)("a provider's sign-in tokens", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.BETTER_AUTH_SECRET = SECRET;

    ({ db } = await import("@onecli/db"));
    const { createOnpremAuth } = await import("./better-auth");
    const { withoutLegacyLocalRow } = await import("../testing/scoped-prisma");

    auth = createOnpremAuth({
      secret: SECRET,
      baseURL: BASE_URL,
      trustedOrigins: [BASE_URL],
      prisma: withoutLegacyLocalRow(db),
      google: { clientId: "proof-client", clientSecret: "proof-secret" },
    });

    await cleanup();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await cleanup();
  });

  it("signs a new person in through the provider and stores no token", async () => {
    const provider = stubProvider("google-sub-1", GOOGLE_EMAIL);
    const jar = cookieJar();

    const done = await throughProvider(jar, "/sign-in/social");

    // The sign-in itself worked: a redirect to where it was asked to land,
    // not to the error page, and a session cookie.
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).not.toContain("error=");
    expect(jar.has(SESSION_COOKIE)).toBe(true);
    // The provider was really asked, so the tokens really arrived.
    expect(provider.calls).toEqual([TOKEN_ENDPOINT]);

    const [account, ...rest] = await accountsOf(GOOGLE_EMAIL);
    expect(rest).toEqual([]);
    // The link is the provider and its account id. Those stay.
    expect(account).toMatchObject({
      providerId: "google",
      accountId: "google-sub-1",
      accessToken: null,
      refreshToken: null,
      idToken: null,
    });
    await expectNoTokenStored(provider.idToken);

    const session = await call(jar, "GET", "/get-session");
    await expect(session.json()).resolves.toMatchObject({
      user: { email: GOOGLE_EMAIL },
    });
  });

  it("clears a row written before this, the next time that person signs in", async () => {
    // A row as an earlier build stored it.
    const [before] = await accountsOf(GOOGLE_EMAIL);
    await db.account.update({
      where: { id: before?.id },
      data: {
        accessToken: "stored-before-access",
        refreshToken: "stored-before-refresh",
        idToken: "stored-before-id",
      },
    });

    const provider = stubProvider("google-sub-1", GOOGLE_EMAIL);
    const jar = cookieJar();
    const done = await throughProvider(jar, "/sign-in/social");

    expect(done.status).toBe(302);
    expect(done.headers.get("location")).not.toContain("error=");
    expect(jar.has(SESSION_COOKIE)).toBe(true);

    const accounts = await accountsOf(GOOGLE_EMAIL);
    // The same row, not a second one: the link was found without a token.
    expect(accounts.map((a) => a.id)).toEqual([before?.id]);
    expect(accounts[0]).toMatchObject({
      accessToken: null,
      refreshToken: null,
      idToken: null,
    });
    await expectNoTokenStored(provider.idToken);
  });

  it("signs out, and the cookie stops working", async () => {
    stubProvider("google-sub-1", GOOGLE_EMAIL);
    const jar = cookieJar();
    await throughProvider(jar, "/sign-in/social");
    const cookie = jar.header();
    expect(jar.has(SESSION_COOKIE)).toBe(true);

    const out = await call(jar, "POST", "/sign-out", {});
    expect(out.status).toBe(200);
    expect(jar.has(SESSION_COOKIE)).toBe(false);

    // The cookie as it was before sign-out names a session that is gone.
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    expect(session).toBeNull();
  });

  it("links a provider to a signed-in password account and stores no token", async () => {
    const jar = cookieJar();
    const signUp = await call(jar, "POST", "/sign-up/email", {
      email: LINK_EMAIL,
      password: PASSWORD,
      name: "Link Proof",
    });
    expect(signUp.status).toBe(200);

    const provider = stubProvider(
      "google-sub-2",
      "another-address@example.invalid",
    );
    const done = await throughProvider(jar, "/link-social");
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).not.toContain("error=");
    expect(provider.calls).toEqual([TOKEN_ENDPOINT]);

    const accounts = await accountsOf(LINK_EMAIL);
    expect(accounts.map((a) => a.providerId).sort()).toEqual([
      "credential",
      "google",
    ]);
    for (const account of accounts) {
      expect(account).toMatchObject({
        accessToken: null,
        refreshToken: null,
        idToken: null,
      });
    }
    await expectNoTokenStored(provider.idToken);

    // The password row kept its password: the hooks blank three fields and
    // nothing else. (The next test signs in with it.)
    const credential = accounts.find((a) => a.providerId === "credential");
    expect(credential?.password).toBeTruthy();

    // And the library still lists both links for the signed-in person.
    const listed = await call(jar, "GET", "/list-accounts");
    expect(listed.status).toBe(200);
    const list = (await listed.json()) as { providerId: string }[];
    expect(list.map((a) => a.providerId).sort()).toEqual([
      "credential",
      "google",
    ]);
  });

  it("keeps a changed password working, and the change clears that row too", async () => {
    // Two password sign-ins only: the library allows three in ten seconds.
    const credentialRow = async () =>
      (await accountsOf(LINK_EMAIL)).find((a) => a.providerId === "credential");
    const before = await credentialRow();
    // A row as an earlier build could have left it.
    await db.account.update({
      where: { id: before?.id },
      data: {
        accessToken: "stored-before-access",
        idToken: "stored-before-id",
      },
    });

    const jar = cookieJar();
    const signIn = await call(jar, "POST", "/sign-in/email", {
      email: LINK_EMAIL,
      password: PASSWORD,
    });
    expect(signIn.status).toBe(200);
    const changed = await call(jar, "POST", "/change-password", {
      currentPassword: PASSWORD,
      newPassword: `${PASSWORD} two`,
    });
    expect(changed.status).toBe(200);

    const after = await credentialRow();
    expect(after?.id).toBe(before?.id);
    expect(after?.password).toBeTruthy();
    expect(after?.password).not.toBe(before?.password);
    expect(after).toMatchObject({
      accessToken: null,
      refreshToken: null,
      idToken: null,
    });

    const again = await call(cookieJar(), "POST", "/sign-in/email", {
      email: LINK_EMAIL,
      password: `${PASSWORD} two`,
    });
    expect(again.status).toBe(200);
  });

  describe("the three token routes", () => {
    const signedIn = async (): Promise<Jar> => {
      stubProvider("google-sub-1", GOOGLE_EMAIL);
      const jar = cookieJar();
      await throughProvider(jar, "/sign-in/social");
      expect(jar.has(SESSION_COOKIE)).toBe(true);
      vi.unstubAllGlobals();
      return jar;
    };

    const body = { providerId: "google" };

    it.each(PROVIDER_TOKEN_PATHS)(
      "%s answers not found, signed in or not, and calls no provider",
      async (path) => {
        const jar = await signedIn();
        const outbound = vi.fn(async () => {
          throw new Error("a turned-off route reached the provider");
        });
        vi.stubGlobal("fetch", outbound);

        for (const who of [jar, cookieJar()]) {
          for (const method of ["GET", "POST"] as const) {
            const res = await call(
              who,
              method,
              method === "GET" ? `${path}?providerId=google` : path,
              method === "POST" ? body : undefined,
            );
            expect(res.status, `${method} ${path}`).toBe(404);
            const text = await res.text();
            expect(text).not.toContain(ACCESS);
            expect(text).not.toContain(REFRESH);
          }
        }
        expect(outbound).not.toHaveBeenCalled();
      },
    );

    it.each(PROVIDER_TOKEN_PATHS)(
      "%s gives no token under any other spelling of its path",
      async (path) => {
        const jar = await signedIn();
        const outbound = vi.fn(async () => {
          throw new Error("a turned-off route reached the provider");
        });
        vi.stubGlobal("fetch", outbound);

        const name = path.slice(1);
        const spellings = [
          `${path}/`,
          `${path}//`,
          `/${path}`,
          `/.${path}`,
          `/x/..${path}`,
          `/${name.toUpperCase()}`,
          `/%${name.charCodeAt(0).toString(16)}${name.slice(1)}`,
          `${path}%2F`,
          `${path};x=1`,
        ];
        for (const spelling of spellings) {
          const res = await call(jar, "POST", spelling, body);
          const text = await res.text();
          // Not found under every spelling. With the routes left on, some
          // of these reach the handler and answer 200 or 400.
          expect(res.status, spelling).toBe(404);
          expect(text, spelling).not.toContain("accessToken");
          expect(text, spelling).not.toContain("idToken");
        }
        expect(outbound).not.toHaveBeenCalled();
      },
    );

    it("a route beside them still answers, so the refusals above are not a dead handler", async () => {
      const jar = await signedIn();
      const res = await call(jar, "GET", "/list-accounts");
      expect(res.status).toBe(200);
    });
  });
});
