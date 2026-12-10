import { hashPassword } from "better-auth/crypto";
import { createOnpremAuth } from "@onecli/api/lib/better-auth";

import { oldKey } from "./credentials.js";
import { seedOldKey } from "./old-key.js";
import type { Cx } from "./scenario.js";

/**
 * A signed-in person, in a browser, for the gateway's control routes.
 *
 * The cookie is minted by the real sign-in library against the test's own
 * database, as the API server mints it, so the gateway validates what a
 * browser would really hold.
 */

/** The secret the cookie is signed with and the gateway verifies with. */
export const SIGN_IN_SECRET = "e2e-better-auth-secret-e2e-better-auth-secret";

/** Spawn env for a gateway that accepts those cookies. */
export const SIGN_IN_ENV = { BETTER_AUTH_SECRET: SIGN_IN_SECRET } as const;

const PASSWORD = "correct horse battery staple";

export interface Person {
  readonly id: string;
  readonly email: string;
  /** The `cookie` header a browser would send. */
  readonly cookie: string;
}

export interface PersonSpec {
  /** A plain member of the seeded organization. Default: not a member. */
  readonly member?: boolean;
}

/**
 * Add a person next to the seeded owner and sign them in. `tag` keeps the
 * ids apart when a scenario adds more than one. The person holds no vault of
 * their own: a build that grants vaults one by one adds that in its own test.
 */
export const addSignedInPerson = async (
  cx: Cx,
  tag: string,
  spec: PersonSpec = {},
): Promise<Person> => {
  const id = `${cx.ids.user}-${tag}`;
  const email = `${cx.ids.nonce}-${tag}@e2e.invalid`;
  const { prisma } = cx.db;

  await prisma.user.create({ data: { id, email, externalAuthId: id } });
  if (spec.member === true) {
    await prisma.organizationMember.create({
      data: {
        organizationId: cx.ids.org,
        userId: id,
        userEmail: email,
        role: "member",
      },
    });
  }

  // The password credential is written with the library's own hasher, then
  // this is an ordinary sign-in: the library writes the session row and
  // signs the cookie.
  await prisma.account.create({
    data: {
      userId: id,
      accountId: id,
      providerId: "credential",
      password: await hashPassword(PASSWORD),
    },
  });
  const auth = createOnpremAuth({
    prisma,
    secret: SIGN_IN_SECRET,
    baseURL: "http://127.0.0.1:10256",
  });
  const response = await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    asResponse: true,
  });
  if (response.status !== 200) {
    throw new Error(`sign-in of ${email} answered ${String(response.status)}`);
  }
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { id, email, cookie };
};

/** A workspace key of the person's own on `vault`. */
export const addVaultKey = async (
  cx: Cx,
  person: Person,
  tag: string,
  vault: string,
): Promise<string> => {
  const key = oldKey("oc_");
  await seedOldKey(cx.db.prisma, {
    id: `${vault}-key-${tag}`,
    key,
    userId: person.id,
    organizationId: cx.ids.org,
    workspaceId: vault,
  });
  return key;
};

export interface SignedInAnswer {
  readonly status: number;
  readonly text: string;
}

/**
 * Call a control route as the signed-in person. `vault` is sent as
 * `X-Workspace-Id`; leave it out to send no header at all.
 */
export const asSignedIn = async (
  origin: string,
  person: Person,
  path: string,
  options: {
    readonly vault?: string;
    readonly method?: "GET" | "POST" | "DELETE";
    readonly body?: Record<string, unknown>;
  } = {},
): Promise<SignedInAnswer> => {
  const res = await fetch(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers: {
      cookie: person.cookie,
      "content-type": "application/json",
      ...(options.vault === undefined
        ? {}
        : { "x-workspace-id": options.vault }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, text: await res.text() };
};
