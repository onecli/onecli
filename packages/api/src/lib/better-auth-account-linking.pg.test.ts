import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// The code under test reaches Prisma at module load, so the proof database is
// pinned first.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

// No case here creates a person, but the suite runs as a build with a team
// (an access check installed) like the other identity suites, so the
// one-person rule cannot read this shared database's other rows. One person
// is proven in one-person.pg.test.ts.
vi.mock("./build-features", () => ({
  buildFeaturesOn: () => true,
  markBuildFeaturesOn: () => undefined,
}));

import { randomUUID } from "node:crypto";
import { db } from "@onecli/db";
import { hashPassword } from "better-auth/crypto";
import {
  GOOGLE_ACCESS_TOKEN,
  GOOGLE_REFRESH_TOKEN,
  SESSION_COOKIE,
  authBrowser,
  cookieJar,
  redirectError,
  stubGoogle,
} from "../testing/google-sign-in";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { withoutLegacyLocalRow } from "../testing/scoped-prisma";
import { createOnpremAuth } from "./better-auth";

/**
 * Google sign-in meeting a password account with the same address, over the
 * real library and real rows.
 *
 * Linking is safe only when BOTH sides proved the address: the password
 * account (its email verified) and Google (`email_verified`). Otherwise
 * whoever registered the address first, or whoever controls a Google
 * account claiming it, could take over the other. The two fences are the
 * library's defaults, kept on purpose (`better-auth.ts`, "TWO FENCES"). The
 * posture test pins the options. This proves what the library does with
 * them. A refusal lands on the login page as `account_not_linked`, which the
 * dashboard maps to "sign in with your password".
 */

const PROOF_URL = proofDatabaseUrl();
const SECRET = "pg-proof-account-linking-secret-pg-proof-linking-01";
const BASE_URL = "http://127.0.0.1:10259";
const PASSWORD = "correct horse battery staple";
const TAG = `account-linking-${randomUUID()}`;
const email = (who: string) => `${who}-${TAG}@example.invalid`;
const googleSub = (who: string) => `google-${who}-${TAG}`;

const auth = () =>
  createOnpremAuth({
    secret: SECRET,
    baseURL: BASE_URL,
    prisma: withoutLegacyLocalRow(db),
    google: { clientId: "proof-client", clientSecret: "proof-secret" },
  });
const browser = authBrowser(auth, BASE_URL);

/** A person with a password, as sign-up leaves them (unverified by default). */
const seedPasswordAccount = async (who: string, emailVerified: boolean) => {
  const user = await db.user.create({
    data: {
      email: email(who),
      emailVerified,
      externalAuthId: `ba:${randomUUID()}`,
    },
  });
  await db.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: await hashPassword(PASSWORD),
    },
  });
  return user;
};

const googleSignIn = async (who: string, emailVerified: boolean) => {
  const google = stubGoogle({
    sub: googleSub(who),
    email: email(who),
    emailVerified,
  });
  const jar = cookieJar();
  const done = await browser.throughGoogle(jar, "/sign-in/social");
  return { done, jar, idToken: google.idToken };
};

const googleRows = (who: string) =>
  db.account.findMany({
    where: { providerId: "google", accountId: googleSub(who) },
  });

/** Refused: back on the login page with the token, nothing linked. */
const expectRefused = async (
  who: string,
  { done, jar }: Awaited<ReturnType<typeof googleSignIn>>,
) => {
  expect(done.status).toBe(302);
  expect(new URL(done.headers.get("location") ?? "").pathname).toBe(
    "/auth/login",
  );
  expect(redirectError(done)).toBe("account_not_linked");
  expect(jar.has(SESSION_COOKIE)).toBe(false);
  expect(await googleRows(who)).toEqual([]);
  // The password account is untouched and still the only way in.
  const signIn = await auth().api.signInEmail({
    body: { email: email(who), password: PASSWORD },
    asResponse: true,
  });
  expect(signIn.status).toBe(200);
};

const purge = async () => {
  const users = await db.user.findMany({
    where: { email: { endsWith: `-${TAG}@example.invalid` } },
    select: { id: true },
  });
  const ids = users.map((u) => u.id);
  await db.session.deleteMany({ where: { userId: { in: ids } } });
  await db.account.deleteMany({ where: { userId: { in: ids } } });
  await db.user.deleteMany({ where: { id: { in: ids } } });
};

describe.skipIf(!PROOF_URL)("Google meeting a password account", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(purge);

  it("refuses to link while the password account's address is unverified", async () => {
    // The case the fence exists for: whoever registered the address first,
    // without proving it, must not absorb the real owner's Google identity.
    await seedPasswordAccount("unverified", false);
    await expectRefused("unverified", await googleSignIn("unverified", true));
  });

  it("refuses to link when Google has not verified the address", async () => {
    await seedPasswordAccount("google-unverified", true);
    await expectRefused(
      "google-unverified",
      await googleSignIn("google-unverified", false),
    );
  });

  it("links to the same person when both sides verified the address", async () => {
    const person = await seedPasswordAccount("both-verified", true);

    const { done, jar, idToken } = await googleSignIn("both-verified", true);
    expect(done.status).toBe(302);
    expect(redirectError(done)).toBeNull();
    expect(jar.has(SESSION_COOKIE)).toBe(true);

    // The same person, now with both ways in, and no second user.
    const session = await browser.call(jar, "GET", "/get-session");
    await expect(session.json()).resolves.toMatchObject({
      user: { id: person.id, email: email("both-verified") },
    });
    expect(
      await db.user.count({ where: { email: email("both-verified") } }),
    ).toBe(1);
    const accounts = await db.account.findMany({
      where: { userId: person.id },
    });
    expect(accounts.map((a) => a.providerId).sort()).toEqual([
      "credential",
      "google",
    ]);

    // The link stores no token from Google.
    const [link, ...rest] = await googleRows("both-verified");
    expect(rest).toEqual([]);
    expect(link).toMatchObject({
      userId: person.id,
      accessToken: null,
      refreshToken: null,
      idToken: null,
    });
    const stored = JSON.stringify(accounts);
    expect(stored).not.toContain(GOOGLE_ACCESS_TOKEN);
    expect(stored).not.toContain(GOOGLE_REFRESH_TOKEN);
    expect(stored).not.toContain(idToken);
  });
});
