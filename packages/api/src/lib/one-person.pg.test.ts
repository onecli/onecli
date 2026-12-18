import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Self-hosted sign-up runs on both test lanes; the code under test reaches
// Prisma at module load, so the proof database is pinned first.
vi.hoisted(() => {
  const proofUrl = process.env.POLICY_PROOF_DATABASE_URL;
  if (proofUrl) process.env.DATABASE_URL = proofUrl;
});

// Whether the build has a team (an access check installed). Off is the
// open-source build. Each case sets it, so both test lanes run every case.
const team = vi.hoisted(() => ({ on: false }));
vi.mock("./build-features", () => ({
  buildFeaturesOn: () => team.on,
  markBuildFeaturesOn: () => undefined,
}));

import { randomUUID } from "node:crypto";
import { db, type Prisma } from "@onecli/db";
import { hashPassword } from "better-auth/crypto";
import {
  SESSION_COOKIE,
  authBrowser,
  cookieJar,
  redirectError,
  stubGoogle,
} from "../testing/google-sign-in";
import { proofDatabaseUrl } from "../testing/pg-proof.js";
import { withoutLegacyLocalRow } from "../testing/scoped-prisma";
import { createOnpremAuth } from "./better-auth";
import { SIGNUP_ONE_PERSON } from "./registration";

/**
 * One person on a build with no team, over the real library and real rows:
 * the first sign-up is taken, a second is refused with the token, people
 * already there (an install upgraded from 2.x) keep signing in, and a build
 * with a team is not touched.
 *
 * The proof database is shared, so "who is here" is scoped to this suite's
 * own rows: the one whole-table read (`registrationState`'s first two users)
 * sees only emails under this run's tag. Everything else is real.
 */

const PROOF_URL = proofDatabaseUrl();
const SECRET = "pg-proof-one-person-secret-pg-proof-one-person-0123";
const BASE_URL = "http://127.0.0.1:10258";
const PASSWORD = "correct horse battery staple";
const TAG = `one-person-${randomUUID()}`;
const email = (who: string) => `${who}-${TAG}@example.invalid`;

/** The table as this suite sees it: only its own people. */
const scoped = (client: typeof db): typeof db => {
  const base = withoutLegacyLocalRow(client);
  const user = new Proxy(base.user, {
    get(target, prop, receiver) {
      if (prop !== "findMany") return Reflect.get(target, prop, receiver);
      const findMany = ((args: Prisma.UserFindManyArgs = {}) =>
        target.findMany({
          ...args,
          where: {
            ...args.where,
            email: { endsWith: `-${TAG}@example.invalid` },
          },
        })) as unknown as typeof target.findMany;
      return findMany;
    },
  });
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "user") return user;
      return Reflect.get(target, prop, receiver);
    },
  });
};

const auth = () =>
  createOnpremAuth({
    secret: SECRET,
    baseURL: BASE_URL,
    prisma: scoped(db),
    google: { clientId: "proof-client", clientSecret: "proof-secret" },
  });

const signUp = (who: string) =>
  auth().api.signUpEmail({
    body: { email: email(who), password: PASSWORD, name: who },
    asResponse: true,
  });

const signIn = (who: string) =>
  auth().api.signInEmail({
    body: { email: email(who), password: PASSWORD },
    asResponse: true,
  });

/** A person who was already here, as on an install upgraded from 2.x. */
const seedPerson = async (who: string) => {
  const user = await db.user.create({
    data: { email: email(who), externalAuthId: `ba:${randomUUID()}` },
  });
  await db.account.create({
    data: {
      userId: user.id,
      accountId: user.id,
      providerId: "credential",
      password: await hashPassword(PASSWORD),
    },
  });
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

describe.skipIf(!PROOF_URL)("one person on a build with no team", () => {
  afterEach(async () => {
    team.on = false;
    vi.unstubAllGlobals();
    await purge();
  });
  afterAll(purge);

  it("takes the first sign-up and refuses a second with the token", async () => {
    expect((await signUp("owner")).status).toBe(200);

    const second = await signUp("second");
    expect(second.status).toBe(403);
    expect(await second.json()).toMatchObject({
      code: SIGNUP_ONE_PERSON,
      message: SIGNUP_ONE_PERSON,
    });
    // Nothing was written for the refused person.
    expect(
      await db.user.findUnique({ where: { email: email("second") } }),
    ).toBeNull();
    // The owner still signs in.
    expect((await signIn("owner")).status).toBe(200);
  });

  it("keeps every person an upgraded install already had, and refuses a new one", async () => {
    await seedPerson("old-one");
    await seedPerson("old-two");

    expect((await signIn("old-one")).status).toBe(200);
    expect((await signIn("old-two")).status).toBe(200);

    const newcomer = await signUp("newcomer");
    expect(newcomer.status).toBe(403);
    expect(await newcomer.json()).toMatchObject({ code: SIGNUP_ONE_PERSON });
  });

  it("leaves sign-up open on a build with a team", async () => {
    team.on = true;
    expect((await signUp("owner")).status).toBe(200);
    expect((await signUp("teammate")).status).toBe(200);
  });

  describe("through Google", () => {
    // The hook's refusal is thrown inside the library's callback, which turns
    // it into a redirect to the login page, never into a JSON answer. The
    // login page reads the token from `?error=` and shows the sentence.
    const googleSub = (who: string) => `google-${who}-${TAG}`;
    const throughGoogle = async (who: string) => {
      stubGoogle({ sub: googleSub(who), email: email(who) });
      const jar = cookieJar();
      const done = await authBrowser(auth, BASE_URL).throughGoogle(
        jar,
        "/sign-in/social",
      );
      return { done, signedIn: jar.has(SESSION_COOKIE) };
    };

    it("refuses a second person, back on the login page with the token", async () => {
      expect((await signUp("owner")).status).toBe(200);

      const { done, signedIn } = await throughGoogle("google-second");
      expect(done.status).toBe(302);
      expect(new URL(done.headers.get("location") ?? "").pathname).toBe(
        "/auth/login",
      );
      expect(redirectError(done)).toBe(SIGNUP_ONE_PERSON);
      expect(signedIn).toBe(false);
      // Nothing was written for the refused person: no user, no link.
      expect(
        await db.user.findUnique({ where: { email: email("google-second") } }),
      ).toBeNull();
      expect(
        await db.account.count({
          where: {
            providerId: "google",
            accountId: googleSub("google-second"),
          },
        }),
      ).toBe(0);
    });

    it("control: takes the same person on a build with a team", async () => {
      expect((await signUp("owner")).status).toBe(200);
      team.on = true;

      const { done, signedIn } = await throughGoogle("google-second");
      expect(done.status).toBe(302);
      expect(redirectError(done)).toBeNull();
      expect(signedIn).toBe(true);
    });
  });
});
