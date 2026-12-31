// No edition pin: it runs in both CI lanes, with a stand-in access
// checker. The real ones are private.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useOwnPool } from "../../testing/pg-own-pool.js";
import {
  proofDatabaseUrl,
  waitForLockWaiters,
} from "../../testing/pg-proof.js";

/**
 * `/v2/signups` on REAL PostgreSQL, through the real HTTP stack: an agent
 * with no account makes an unclaimed account, reads and changes its
 * sign-up with the key it got, and a signed-in person claims it by the
 * link or by the mailed code. Then what the vault lists of what the agent
 * asked for.
 *
 * Another organization holds a vault in every test, so each fence is
 * proved against rows that exist.
 *
 * Time is moved by writing the row's own columns (`expiresAt`, a counter's
 * `lockedUntil`), never by waiting.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();
const P = "signupproof-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
/** An owner of ORG. */
const USER = `${P}user`;
/** A member of ORG with no vault shared: they can use none. */
const MEMBER = `${P}member`;
/** The owner of OTHER_ORG. */
const OTHER = `${P}other`;
const PEOPLE = [USER, MEMBER, OTHER];
const VAULT = `${P}v`;
const VAULT2 = `${P}v2`;
const OTHER_VAULT = `${P}ov`;
const emailOf = (user: string) => `${user}@example.com`;

const DEVICE_KEY_SHAPE = /^oc_device_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;
const AUTH_KEY_SHAPE = /^oc_auth_[a-z2-7]{12}_[0-9A-Za-z]{43}$/;
const CLAIM_TOKEN_SHAPE = /^oc_claim_[0-9A-Za-z]{43}$/;
const CODE_SHAPE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
/** Pinned here, not imported: a change to a limit must change this file. */
const SIGNUPS_PER_HOUR = 20;
const CEILING = 5000;
/** What one read takes of a vault's services, and of its claimed sign-ups. */
const SERVICES_PAGE = 500;
const CLAIMED_PAGE = 50;

// Every line the API's logger writes, at every level.
const logLines = vi.hoisted((): string[] => []);
vi.mock("../logger", async () => {
  const { default: pino } = await import("pino");
  return {
    logger: pino(
      { level: "trace" },
      { write: (line: string) => void logLines.push(line) },
    ),
  };
});

const pepper = vi.hoisted(() => ({ on: true }));
vi.mock("../credentials", async (importOriginal) => {
  const real = await importOriginal<typeof import("../credentials")>();
  return {
    ...real,
    canHashCredentials: () => pepper.on && real.canHashCredentials(),
  };
});

/** The mail provider's stand-in: what it was asked to send. */
const mail = vi.hoisted(() => ({
  configured: false,
  sent: [] as { from: string; to: string; subject: string; text?: string }[],
}));
vi.mock("../../services/email-service", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../services/email-service")>();
  return {
    ...real,
    isEmailConfigured: () => mail.configured,
    sendEmail: async (message: (typeof mail.sent)[number]) => {
      mail.sent.push(message);
      return "mail-id";
    },
  };
});

/** The Test key's seed, as a switch. */
const seed = vi.hoisted(() => ({ fails: false }));
vi.mock("../../services/test-key-seed", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../services/test-key-seed")>();
  return {
    ...real,
    seedTestKey: async (...args: Parameters<typeof real.seedTestKey>) => {
      if (seed.fails) throw new Error("the seed failed");
      return real.seedTestKey(...args);
    },
  };
});

/** The mark that a person ran the first-run steps, as a switch. */
const firstRun = vi.hoisted(() => ({ fails: false }));
vi.mock("../../services/onboarding-service", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../services/onboarding-service")>();
  return {
    ...real,
    markOnboardingCompleteForUser: async (
      ...args: Parameters<typeof real.markOnboardingCompleteForUser>
    ) => {
      if (firstRun.fails) throw new Error("the mark failed");
      return real.markOnboardingCompleteForUser(...args);
    },
  };
});

/** How many pages of a vault's services were read. */
const vaultPages = vi.hoisted(() => ({ read: 0 }));
vi.mock("../../services/service-service", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../services/service-service")>();
  return {
    ...real,
    readUsableServices: async (
      ...args: Parameters<typeof real.readUsableServices>
    ) => {
      vaultPages.read += 1;
      return real.readUsableServices(...args);
    },
  };
});

type Db = typeof import("@onecli/db").db;
let db: Db;
let release: () => Promise<void> = async () => {};
/**
 * Connections held at once, at most, by one case here: 1 (the case's own
 * transaction holding the sign-up's row) + 2 (the claims parked on it) + 1
 * (the query that watches them).
 */
const HELD_AT_ONCE = 1 + 2 + 1;
/** This file's pool: what is held at once, and room for the app's reads. */
const POOL = HELD_AT_ONCE + 2;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let appOrigin: () => string;
let deleteAccount: typeof import("../../services/account-deletion-service.js").deleteAccount;

/**
 * Whether a signed-in call that names no organization is given the
 * person's default one. Self-host does. The hosted build does not.
 * `ownSignIn`: this server runs its own sign-in, which proves no address.
 * Self-host does. On the hosted build the session says what was proven.
 */
const build = { defaultOrganization: true, ownSignIn: true };

/** What a test's sign-in says of its address, beside carrying it. */
const signIn: {
  proof: { emailVerified?: boolean; federatedProvider?: string };
} = { proof: {} };

let addressCounter = 0;
/** A client address no other test uses, so each has its own count. */
const freshAddress = () => {
  addressCounter += 1;
  return `203.0.113.${String(addressCounter)}`;
};

/** The header the caller's address reaches the routes in. */
const fromAddress = (address: string): Record<string, string> => ({
  "x-onecli-peer-ip": address,
});

interface CallOptions {
  /** A bearer credential. Unset with `user`: that person's session. */
  bearer?: string;
  /** The signed-in person. Unset with no bearer: no credential at all. */
  user?: string;
  /** The organization the call names. `null`: it names none. */
  org?: string | null;
  headers?: Record<string, string>;
}

interface Answer {
  status: number;
  text: string;
  retryAfter: string | null;
  cacheControl: string | null;
}

const call = async (
  method: string,
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<Answer> => {
  const authorization = options.bearer
    ? `Bearer ${options.bearer}`
    : options.user
      ? `Bearer s-${options.user}`
      : null;
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      ...(authorization === null ? {} : { authorization }),
      ...(options.user && !options.bearer && options.org !== null
        ? { "x-organization-id": options.org ?? ORG }
        : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: res.status,
    text: await res.text(),
    retryAfter: res.headers.get("retry-after"),
    cacheControl: res.headers.get("cache-control"),
  };
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const bodyOf = (res: Answer): Record<string, unknown> => {
  const body: unknown = JSON.parse(res.text);
  if (!isRecord(body)) throw new Error("the answer is not an object");
  return body;
};

const text = (body: Record<string, unknown>, field: string): string => {
  const value = body[field];
  if (typeof value !== "string") throw new Error(`no ${field} in the answer`);
  return value;
};

/** The `/v2` error of a refusal: its status, code and message. */
const refusal = (res: Answer) => {
  const error = bodyOf(res).error;
  if (!isRecord(error)) throw new Error("not the /v2 error shape");
  return {
    status: res.status,
    code: text(error, "code"),
    message: text(error, "message"),
  };
};

interface Started {
  id: string;
  key: string;
  claimUrl: string;
  claimToken: string;
  code: string;
  organizationId: string;
  vaultId: string;
  body: Record<string, unknown>;
}

/** Starts a sign-up on a person's computer, unless the body says more. */
const startCall = (
  body: Record<string, unknown> = {},
  address = freshAddress(),
) =>
  call(
    "POST",
    "/signups",
    { computer: "person", ...body },
    { headers: fromAddress(address) },
  );

const start = async (
  body: Record<string, unknown> = {},
  address = freshAddress(),
): Promise<Started> => {
  const res = await startCall(body, address);
  expect(res.status).toBe(201);
  const answer = bodyOf(res);
  const claimUrl = text(answer, "claimUrl");
  return {
    id: text(answer, "id"),
    key: text(answer, "key"),
    claimUrl,
    claimToken: claimUrl.slice(claimUrl.indexOf("#") + 1),
    code: text(answer, "code"),
    organizationId: text(answer, "organizationId"),
    vaultId: text(answer, "vaultId"),
    body: answer,
  };
};

const me = (key: string) =>
  call("GET", "/signups/me", undefined, { bearer: key });

/** The sign-up's own key fetches the key its claim made of the other kind. */
const fetchNewKey = (key: string) =>
  call("POST", "/signups/me/key", undefined, { bearer: key });

const lookUp = (claimToken: string) =>
  call("POST", "/signups/lookup", { claimToken });

const verify = (code: string, options: CallOptions = { user: USER }) =>
  call("POST", "/signups/verify", { code }, options);

/** What a claim picks unless told more: a device that manages, on VAULT. */
const DEVICE_CHOICE = { as: "device", vault: { id: VAULT }, manage: true };

/** Claims by the link's token, as DEVICE_CHOICE unless told more. */
const claim = (
  signup: Pick<Started, "id" | "claimToken">,
  options: CallOptions = { user: USER },
  choice: Record<string, unknown> = {},
) =>
  call(
    "POST",
    `/signups/${signup.id}/claim`,
    { claimToken: signup.claimToken, ...DEVICE_CHOICE, ...choice },
    options,
  );

/** Claims as a machine on `vault`, which USER manages. */
const claimAsMachine = (
  signup: Pick<Started, "id" | "claimToken">,
  vault: Record<string, unknown> = { id: VAULT },
  options: CallOptions = { user: USER },
) =>
  call(
    "POST",
    `/signups/${signup.id}/claim`,
    { claimToken: signup.claimToken, as: "machine", vault },
    options,
  );

const claimByCode = (
  signup: Pick<Started, "id" | "code">,
  options: CallOptions = { user: USER },
  choice: Record<string, unknown> = {},
) =>
  call(
    "POST",
    `/signups/${signup.id}/claim`,
    { code: signup.code, ...DEVICE_CHOICE, ...choice },
    options,
  );

/** A code of the right shape that no sign-up has. */
const wrongCode = (n: number) =>
  `BBBB-BBB${"BCDFGHJKLMNPQRSTVWXZ"[n % 20] ?? "B"}`;

const rowOf = (id: string) => db.signup.findUnique({ where: { id } });

const organizationOf = (id: string) =>
  db.organization.findUnique({ where: { id } });

/** A key in VAULT, as a person makes one. Its row, for `createMany` too. */
const keyRow = (id: string, hostPattern: string, createdAt = new Date()) => ({
  id: `${P}${id}`,
  name: id,
  type: "generic",
  encryptedValue: "stored-value-9d2c",
  hostPattern,
  scope: "workspace",
  workspaceId: VAULT,
  organizationId: ORG,
  createdAt,
});

/** Connects `api.stripe.com` in VAULT. */
const connectStripe = (createdAt?: Date) =>
  db.secret.create({ data: keyRow("stripe", "api.stripe.com", createdAt) });

/** A host is its own label. */
const STRIPE = {
  name: "api.stripe.com",
  kind: "host",
  label: "api.stripe.com",
};

/** The names in an answer's `services`, in its order. */
const namesIn = (res: Answer) => {
  const { services } = bodyOf(res);
  if (!Array.isArray(services)) throw new Error("no services");
  return services.map((s: unknown) => (isRecord(s) ? s.name : null));
};

/** Everything the API logged and everything it stored about a sign-up. */
const everythingKept = async (id: string): Promise<string> =>
  JSON.stringify([
    await rowOf(id),
    await db.auditLog.findMany({
      where: { metadata: { path: ["signupId"], equals: id } },
    }),
    logLines,
  ]);

/**
 * Runs two claims of one sign-up at once for real. Its row is locked in a
 * transaction of the test's own, the claims start, and the lock is let go
 * only when both are parked on it. So they cross by construction, never by
 * luck: with the row lock taken out of the claim, none comes to wait and
 * this fails by the helper's own words. Counted by the query they wait in,
 * not by who blocks them: the second waits behind the first, not behind
 * the test.
 */
const crossedOnRow = async <T>(
  signupId: string,
  calls: (() => Promise<T>)[],
): Promise<T[]> => {
  let running: Promise<T>[] = [];
  try {
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM signups WHERE id = ${signupId} FOR UPDATE`;
      running = calls.map((startCall) => startCall());
      await waitForLockWaiters(db, {
        count: calls.length,
        queryLike: "%FROM signups%FOR UPDATE%",
        timeoutMs: 2_000,
      });
    });
  } catch (error) {
    // The calls still end: nothing is left running into the next test.
    await Promise.allSettled(running);
    throw error;
  }
  return Promise.all(running);
};

describe.skipIf(!PROOF_URL)("/v2/signups (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    // Seals the Test key. Built here: no key-shaped literal in the file.
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db, release } = await useOwnPool(PROOF_URL ?? "", POOL));
    ({ appOrigin } = await import("../public-origins.js"));
    ({ deleteAccount } =
      await import("../../services/account-deletion-service.js"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    const { membershipAccessCheck } =
      await import("../../testing/membership-access-check.js");
    const { testCapabilities } =
      await import("../../testing/build-capabilities.js");
    initSessionEnforcer(async () => null);
    app = createApiApp(
      {
        getSession: async (request) => {
          const user = (request.headers.get("authorization") ?? "").replace(
            "Bearer s-",
            "",
          );
          return PEOPLE.includes(user)
            ? { id: `${user}-auth`, email: emailOf(user), ...signIn.proof }
            : null;
        },
      },
      {
        hooks: {
          accessCheck: membershipAccessCheck,
          // A pass-through: the build's own throttle has its own test.
          signupThrottle: async (_c, next) => next(),
          capabilities: {
            ...testCapabilities(false),
            get defaultWorkspaceFallback() {
              return build.defaultOrganization;
            },
            get localSignIn() {
              return build.ownSignIn;
            },
          },
        },
      },
    );
  });

  const clean = async () => {
    // Unclaimed accounts first, by the product's own deletion.
    const placeholders = await db.user.findMany({
      where: { externalAuthId: { startsWith: "signup-" } },
      select: { id: true, email: true },
    });
    for (const { id, email } of placeholders) {
      await deleteAccount({ userId: id, userEmail: email });
    }
    // These two tables are this suite's alone while it runs: the pg
    // project runs one file at a time (`singleFork` in vitest.config.ts).
    await db.signup.deleteMany({});
    await db.throttleCounter.deleteMany({});
    const orgs = { in: [ORG, OTHER_ORG] };
    await db.auditLog.deleteMany({ where: { organizationId: orgs } });
    await db.auditLog.deleteMany({ where: { userId: { in: PEOPLE } } });
    await db.agentSession.deleteMany({ where: { organizationId: orgs } });
    await db.identity.deleteMany({ where: { organizationId: orgs } });
    await db.secret.deleteMany({ where: { id: { startsWith: P } } });
    await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
    await db.workspace.deleteMany({ where: { organizationId: orgs } });
    await db.organizationMember.deleteMany({
      where: { organizationId: orgs },
    });
    await db.user.deleteMany({ where: { id: { in: PEOPLE } } });
    await db.organization.deleteMany({ where: { id: orgs } });
  };

  beforeEach(async () => {
    build.ownSignIn = true;
    signIn.proof = {};
    pepper.on = true;
    seed.fails = false;
    firstRun.fails = false;
    mail.configured = false;
    mail.sent.length = 0;
    logLines.length = 0;
    await clean();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const [org, people, vaults] of [
      [
        ORG,
        [
          [USER, "owner"],
          [MEMBER, "member"],
        ],
        [VAULT, VAULT2],
      ],
      [OTHER_ORG, [[OTHER, "owner"]], [OTHER_VAULT]],
    ] as const) {
      await db.organization.create({
        data: { id: org, name: org, slug: `${org}-slug` },
      });
      for (const [user, role] of people) {
        await db.user.create({
          data: {
            id: user,
            email: emailOf(user),
            externalAuthId: `${user}-auth`,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId: org,
            userId: user,
            userEmail: emailOf(user),
            role,
          },
        });
      }
      for (const vault of vaults) {
        await db.workspace.create({
          data: {
            id: vault,
            name: vault,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    }
  });

  afterAll(async () => {
    // The fetch stand-in goes first: a clean that fails must not leave it
    // to the next file in the fork.
    vi.unstubAllGlobals();
    try {
      if (db) await clean();
    } finally {
      await release();
    }
  });

  describe("the sign-up", () => {
    it("makes an unclaimed account and answers its key, link and code once", async () => {
      const before = Date.now();
      const res = await startCall({ name: "build-box", kind: "claude" });
      expect(res.status).toBe(201);
      expect(res.cacheControl).toBe("no-store");
      const body = bodyOf(res);
      expect(text(body, "key")).toMatch(DEVICE_KEY_SHAPE);
      const claimUrl = text(body, "claimUrl");
      const [page, token] = claimUrl.split("#");
      expect(page).toBe(`${appOrigin()}/claim`);
      expect(token).toMatch(CLAIM_TOKEN_SHAPE);
      expect(text(body, "code")).toMatch(CODE_SHAPE);
      expect(body).toMatchObject({
        status: "unclaimed",
        openedAt: null,
        claimedAt: null,
        claimedBy: null,
        manages: false,
        email: null,
        services: [],
        unknownServices: [],
        mail: "none",
        computer: "person",
        claimedAs: null,
        replaceKey: false,
      });
      expect(body.identity).toMatchObject({
        kind: "device",
        name: "build-box",
      });
      const expiresAt = new Date(text(body, "expiresAt")).getTime();
      expect(expiresAt).toBeGreaterThanOrEqual(before + 7 * DAY);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 7 * DAY);

      // The organization carries the mark, with the same end.
      const organization = await organizationOf(text(body, "organizationId"));
      expect(organization?.unclaimedUntil?.getTime()).toBe(expiresAt);
      // Its one vault holds the Test key, and nothing else.
      const services = await db.secret.findMany({
        where: { workspaceId: text(body, "vaultId") },
        select: { name: true, hostPattern: true },
      });
      expect(services).toEqual([
        { name: "Test key", hostPattern: "httpbin.org" },
      ]);
      // The key only starts agent sessions: it holds no right.
      const keys = await db.identityAuthKey.findMany({
        where: { organizationId: text(body, "organizationId") },
        select: { permissions: true, revokedAt: true },
      });
      expect(keys).toEqual([{ permissions: [], revokedAt: null }]);
      // Its owner on paper is a placeholder nobody can sign in as.
      const row = await rowOf(text(body, "id"));
      const placeholder = await db.user.findUnique({
        where: { id: row?.placeholderUserId ?? "" },
      });
      expect(placeholder?.externalAuthId).toBe(`signup-${text(body, "id")}`);
      expect(placeholder?.email).toMatch(/@unclaimed\.invalid$/);
      expect(
        await db.account.count({ where: { userId: placeholder?.id } }),
      ).toBe(0);
      // One audit row, of the system, in the unclaimed organization.
      const audit = await db.auditLog.findMany({
        where: { resource: "signup" },
        select: {
          organizationId: true,
          userId: true,
          action: true,
          systemActor: true,
        },
      });
      expect(audit).toEqual([
        {
          organizationId: text(body, "organizationId"),
          userId: null,
          action: "create",
          systemActor: "agent-signup",
        },
      ]);
    });

    it("ends the account's key and its sessions with the account", async () => {
      const signup = await start();
      const until = (
        await organizationOf(signup.organizationId)
      )?.unclaimedUntil?.getTime();
      const key = await db.identityAuthKey.findFirstOrThrow({
        where: { organizationId: signup.organizationId },
      });
      expect(key.expiresAt?.getTime()).toBe(until);

      // A session that asks for longer than the account has gets the
      // account's end, when it starts and when its end is moved.
      const asDevice = { bearer: signup.key };
      const endOf = (res: Answer) =>
        new Date(text(bodyOf(res), "expiresAt")).getTime();
      const tokens: string[] = [];
      for (const end of [
        { expiresIn: (90 * DAY) / 1000 },
        { noExpiry: true },
      ]) {
        const started = await call(
          "POST",
          "/agent-sessions",
          { vaultId: signup.vaultId, services: "all", ...end },
          asDevice,
        );
        expect(started.status).toBe(201);
        expect(endOf(started)).toBe(until);
        tokens.push(text(bodyOf(started), "token"));
        const moved = await call(
          "PATCH",
          `/agent-sessions/${text(bodyOf(started), "id")}`,
          end,
          asDevice,
        );
        expect(moved.status).toBe(200);
        expect(endOf(moved)).toBe(until);
      }
      // A shorter one keeps its own end.
      const short = await call(
        "POST",
        "/agent-sessions",
        { vaultId: signup.vaultId, services: "all", expiresIn: 3600 },
        asDevice,
      );
      expect(endOf(short)).toBeLessThan(until ?? 0);

      // The week is over and the clean-up has not run: the account is
      // still there, and nothing of it works.
      const over = new Date(Date.now() - MINUTE);
      const ofAccount = { organizationId: signup.organizationId };
      await db.organization.update({
        where: { id: signup.organizationId },
        data: { unclaimedUntil: over },
      });
      await db.signup.update({
        where: { id: signup.id },
        data: { expiresAt: over },
      });
      const ended = { where: ofAccount, data: { expiresAt: over } };
      await db.identityAuthKey.updateMany(ended);
      await db.agentSession.updateMany(ended);
      expect(await organizationOf(signup.organizationId)).not.toBeNull();
      expect((await me(signup.key)).status).toBe(401);
      for (const bearer of tokens) {
        expect(
          (await call("GET", "/agent-sessions/me", undefined, { bearer }))
            .status,
        ).toBe(401);
      }
    });

    it("stores and logs no key, token, code or address", async () => {
      const address = "ada.lovelace@example.org";
      const signup = await start({ email: address, services: ["github"] });
      const kept = await everythingKept(signup.id);
      for (const secret of [
        signup.key,
        signup.claimToken,
        signup.code,
        signup.code.replace("-", ""),
        address,
        "ada.lovelace",
      ]) {
        expect(kept).not.toContain(secret);
      }
      // What is kept of the address: a masked form and a hash.
      const row = await rowOf(signup.id);
      expect(row?.emailMasked).toBe("a***@example.org");
      expect(row?.emailHash).toMatch(/^[0-9a-f]{64}$/);
      expect(signup.body.email).toBe("a***@example.org");
    });

    it("sorts what was asked into apps, hosts and names it does not know", async () => {
      const signup = await start({
        services: [
          "github",
          "GitHub",
          "api.stripe.com",
          "api.stripe.com:443",
          "API.Stripe.com:8443",
          "githb",
          "Not A Thing!",
        ],
      });
      // A host is kept as the gateway matches one: without its port.
      expect(signup.body.services).toEqual([
        { name: "github", kind: "app", label: "GitHub", state: "asked" },
        {
          name: "api.stripe.com",
          kind: "host",
          label: "api.stripe.com",
          state: "asked",
        },
      ]);
      const unknown = signup.body.unknownServices;
      if (!Array.isArray(unknown)) throw new Error("no unknownServices");
      expect(unknown).toHaveLength(2);
      expect(unknown[0]).toMatchObject({ name: "githb" });
      expect(isRecord(unknown[0]) && unknown[0].closest).toContain("github");
      expect(unknown[1]).toEqual({ name: "Not A Thing!", closest: [] });
      // Only what is an app or a host is kept.
      expect((await rowOf(signup.id))?.services).toEqual([
        "github",
        "api.stripe.com",
      ]);
    });

    it("refuses a body it does not know, and makes nothing", async () => {
      for (const body of [
        { organizationId: ORG },
        { services: Array.from({ length: 21 }, (_, i) => `a${String(i)}.io`) },
        { email: "not an address" },
        { name: "two\nlines" },
        { kind: "Has Spaces" },
      ]) {
        const res = await startCall(body);
        expect(refusal(res)).toMatchObject({
          status: 422,
          code: "validation_failed",
        });
      }
      expect(await db.signup.count()).toBe(0);
    });

    it("counts sign-ups per address, and IPv6 by its /64", async () => {
      const address = "2001:db8:aa:bb::1";
      for (let i = 0; i < SIGNUPS_PER_HOUR; i += 1) {
        expect((await startCall({}, address)).status).toBe(201);
      }
      // Another address of the same /64 is the same caller.
      const res = await startCall({}, "2001:db8:aa:bb:ffff::2");
      expect(refusal(res)).toMatchObject({ status: 429, code: "rate_limited" });
      expect(Number(res.retryAfter)).toBeGreaterThan(0);
      expect(Number(res.retryAfter)).toBeLessThanOrEqual(60 * 60);
      expect(await db.signup.count()).toBe(SIGNUPS_PER_HOUR);
      // Another /64 is not held.
      expect((await startCall({}, "2001:db8:aa:cc::1")).status).toBe(201);
    });

    it("refuses at the ceiling of live unclaimed accounts, and logs it as an error", async () => {
      const soon = new Date(Date.now() + DAY);
      await db.signup.createMany({
        data: Array.from({ length: CEILING }, (_, i) => ({
          id: `${P}filler-${String(i)}`,
          claimTokenHash: `${P}token-${String(i)}`,
          codeHash: "x",
          keyTokenId: `${P}key-${String(i)}`,
          keySecretHash: "x",
          expiresAt: soon,
        })),
      });
      const res = await startCall();
      expect(refusal(res)).toMatchObject({ status: 429, code: "rate_limited" });
      expect(res.retryAfter).toBe("3600");
      expect(await db.signup.count()).toBe(CEILING);
      expect(
        logLines.some(
          (line) => line.includes('"level":50') && line.includes("ceiling"),
        ),
      ).toBe(true);
      // One that ended makes room: only live ones count.
      await db.signup.update({
        where: { id: `${P}filler-0` },
        data: { expiresAt: new Date(Date.now() - MINUTE) },
      });
      expect((await startCall()).status).toBe(201);
    });

    it("answers 503 with no pepper, and makes nothing", async () => {
      pepper.on = false;
      const res = await startCall();
      expect(refusal(res)).toMatchObject({ status: 503, code: "unavailable" });
      expect(await db.signup.count()).toBe(0);
    });

    it("undoes the whole account when the Test key cannot be seeded", async () => {
      const organizations = await db.organization.count();
      const people = await db.user.count();
      seed.fails = true;
      const res = await startCall({ name: "build-box" });
      expect(refusal(res)).toMatchObject({ status: 503, code: "unavailable" });
      expect(await db.signup.count()).toBe(0);
      expect(await db.organization.count()).toBe(organizations);
      expect(await db.user.count()).toBe(people);
      expect(await db.identity.count({ where: { name: "build-box" } })).toBe(0);
    });
  });

  describe("the claim mail", () => {
    it("goes once to the bound address, in fixed words and with no secret", async () => {
      mail.configured = true;
      const signup = await start({
        name: "<b>click here</b>",
        email: emailOf(USER),
      });
      expect(signup.body.mail).toBe("sent");
      expect(mail.sent).toHaveLength(1);
      const [sent] = mail.sent;
      expect(sent?.to).toBe(emailOf(USER));
      expect(sent?.from).toBe("OneCLI <claim@onecli.sh>");
      // The link carries no token, and nothing the agent wrote is in it.
      expect(sent?.text).toContain(`${appOrigin()}/claim\n`);
      const whole = JSON.stringify(sent);
      for (const kept of [
        signup.claimToken,
        signup.code,
        signup.code.replace("-", ""),
        "click here",
        "#",
      ]) {
        expect(whole).not.toContain(kept);
      }
    });

    it("is not sent with no provider, or past a limit", async () => {
      // No provider.
      expect((await start({ email: emailOf(USER) })).body.mail).toBe(
        "not_sent",
      );
      expect(mail.sent).toHaveLength(0);
      // A provider: one mail a day to one address, whoever asks. The try
      // above took no slot of it.
      mail.configured = true;
      expect((await start({ email: emailOf(USER) })).body.mail).toBe("sent");
      expect((await start({ email: emailOf(USER) })).body.mail).toBe(
        "not_sent",
      );
      // Three mails a day from one caller, whoever they go to.
      const caller = freshAddress();
      for (const n of [1, 2, 3]) {
        const res = await start({ email: `p${String(n)}@example.org` }, caller);
        expect(res.body.mail).toBe("sent");
      }
      expect((await start({ email: "p4@example.org" }, caller)).body.mail).toBe(
        "not_sent",
      );
      // A caller past its own limit used up nothing of p4's one mail.
      expect((await start({ email: "p4@example.org" })).body.mail).toBe("sent");
      expect(mail.sent.map((m) => m.to)).toEqual([
        emailOf(USER),
        "p1@example.org",
        "p2@example.org",
        "p3@example.org",
        "p4@example.org",
      ]);
    });
  });

  describe("the sign-up's own key", () => {
    it("reads its sign-up, and nobody else's key or session does", async () => {
      const signup = await start({ services: ["github"] });
      const other = await start();
      const res = await me(signup.key);
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toMatchObject({
        id: signup.id,
        status: "unclaimed",
        manages: false,
        organizationId: signup.organizationId,
        vaultId: signup.vaultId,
        services: [
          { name: "github", kind: "app", label: "GitHub", state: "asked" },
        ],
      });
      // No secret is ever read back.
      expect(res.text).not.toContain("oc_");
      expect(res.text).not.toContain(signup.code);
      // Each key reads its own.
      expect(bodyOf(await me(other.key)).id).toBe(other.id);
      // A person's session is not a device key.
      expect(
        (await call("GET", "/signups/me", undefined, { user: USER })).status,
      ).toBe(401);
      expect((await call("GET", "/signups/me")).status).toBe(401);
    });

    it("changes what it asks for and the address, while unclaimed", async () => {
      mail.configured = true;
      const signup = await start({ services: ["github"] });
      const change = (body: Record<string, unknown>) =>
        call("PATCH", "/signups/me", body, {
          bearer: signup.key,
          headers: fromAddress(freshAddress()),
        });

      const asked = await change({ services: ["linear", "nope"] });
      expect(asked.status).toBe(200);
      expect(bodyOf(asked)).toMatchObject({
        services: [
          { name: "linear", kind: "app", label: "Linear", state: "asked" },
        ],
        unknownServices: [{ name: "nope" }],
        mail: "none",
        email: null,
      });

      // A new address is bound and mailed.
      const bound = await change({ email: emailOf(USER) });
      expect(bodyOf(bound)).toMatchObject({
        mail: "sent",
        email: `s***@example.com`,
        // What was asked is untouched by a change of address.
        services: [
          { name: "linear", kind: "app", label: "Linear", state: "asked" },
        ],
      });
      // Asking for the same address again changes nothing and mails nobody.
      const again = await change({ email: emailOf(USER) });
      expect(again.status).toBe(200);
      expect(bodyOf(again)).toMatchObject({
        mail: "none",
        email: "s***@example.com",
      });
      // Nor does a change of nothing at all.
      expect((await change({})).status).toBe(200);
      expect(mail.sent).toHaveLength(1);

      // null: bound to no address again.
      const unbound = await change({ email: null });
      expect(bodyOf(unbound)).toMatchObject({ mail: "none", email: null });
      const row = await rowOf(signup.id);
      expect(row?.emailHash).toBeNull();
      expect(row?.emailMasked).toBeNull();

      expect((await change({ status: "claimed" })).status).toBe(422);
      expect((await rowOf(signup.id))?.status).toBe("unclaimed");

      // Each change that wrote is in the audit log of the unclaimed
      // organization, by the system, with what was asked and no address.
      const audit = await db.auditLog.findMany({
        where: { resource: "signup", action: "update" },
        select: {
          organizationId: true,
          userId: true,
          systemActor: true,
          metadata: true,
        },
      });
      const written = (metadata: Record<string, unknown>) => ({
        organizationId: signup.organizationId,
        userId: null,
        systemActor: "agent-signup",
        metadata: expect.objectContaining({ signupId: signup.id, ...metadata }),
      });
      expect(audit).toHaveLength(3);
      expect(audit).toEqual(
        expect.arrayContaining([
          written({ services: ["linear"] }),
          written({ email: "bound" }),
          written({ email: "cleared" }),
        ]),
      );
      expect(JSON.stringify(audit)).not.toContain("example.com");
    });

    it("reads nothing of a vault its person can no longer use", async () => {
      const signup = await start({ services: [STRIPE.name] });
      // An admin uses every vault of the organization. A member uses only
      // the ones shared with them, and none is shared here.
      const standing = (role: string) =>
        db.organizationMember.update({
          where: {
            organizationId_userId: { organizationId: ORG, userId: MEMBER },
          },
          data: { role },
        });
      await standing("admin");
      expect((await claim(signup, { user: MEMBER })).status).toBe(200);
      await connectStripe();
      expect(bodyOf(await me(signup.key)).services).toEqual([
        { ...STRIPE, state: "connected" },
      ]);

      // No longer an admin, and still in the organization: the key works,
      // and is told nothing of the vault's services.
      await standing("member");
      const res = await me(signup.key);
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toMatchObject({
        status: "claimed",
        organizationId: ORG,
        vaultId: VAULT,
        services: [{ ...STRIPE, state: "asked" }],
      });
    });

    it("reads a host asked with a port as connected once a service serves the host", async () => {
      const signup = await start({ services: ["api.stripe.com:443"] });
      expect((await claim(signup)).status).toBe(200);
      const before = await me(signup.key);
      expect(bodyOf(before).services).toEqual([{ ...STRIPE, state: "asked" }]);
      await connectStripe();
      const after = await me(signup.key);
      expect(bodyOf(after).services).toEqual([
        { ...STRIPE, state: "connected" },
      ]);
      // And it is off the vault's list of what agents still wait for.
      const { requestedServicesOf } =
        await import("../../services/agent-signup-service.js");
      expect(
        await requestedServicesOf({ organizationId: ORG, id: VAULT }),
      ).toEqual([]);
    });

    it("answers for the person's account when a claim lands after its key was checked", async () => {
      const { identityKeyStanding } =
        await import("../../services/identity-auth.js");
      const { getSignup } =
        await import("../../services/agent-signup-service.js");
      const signup = await start({
        name: "build-box",
        services: [STRIPE.name],
      });
      // The key as a call's check reads it, before the claim.
      const checked = await identityKeyStanding(signup.key);
      if (checked?.is !== "works" || checked.principal.kind !== "device") {
        throw new Error("the key did not check out");
      }
      expect(checked.principal.organizationId).toBe(signup.organizationId);

      expect((await claim(signup)).status).toBe(200);
      await connectStripe();
      const device = await db.identity.findFirstOrThrow({
        where: { organizationId: ORG, userId: USER },
      });
      // Nothing of the account that is gone: the organization, the device
      // and the rights are the ones the claim left the key with.
      expect(
        await getSignup({ signupId: signup.id, identity: checked.principal }),
      ).toMatchObject({
        status: "claimed",
        organizationId: ORG,
        vaultId: VAULT,
        manages: true,
        identity: { id: device.id, kind: "device", name: "build-box" },
        services: [{ ...STRIPE, state: "connected" }],
      });

      // A key whose unclaimed account is gone, and that nobody claimed,
      // reads no sign-up.
      const lone = await start();
      const alone = await identityKeyStanding(lone.key);
      if (alone?.is !== "works") throw new Error("the key did not check out");
      await db.identityAuthKey.deleteMany({
        where: { organizationId: lone.organizationId },
      });
      await expect(
        getSignup({ signupId: lone.id, identity: alone.principal }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("never answers a sign-out done when a claim kept the key, whichever came first", async () => {
      const { identityKeyStanding } =
        await import("../../services/identity-auth.js");
      const { claimDeviceKeyInTx, signOutDevices } =
        await import("../../services/device-service.js");
      // A sign-up, the sign-out its key was let in for before any claim,
      // and the claim's move of that key into the person's account.
      const crossed = async () => {
        const signup = await start({ name: "build-box" });
        const checked = await identityKeyStanding(signup.key);
        if (checked?.is !== "works" || checked.principal.kind !== "device") {
          throw new Error("the key did not check out");
        }
        const old = checked.principal;
        const keyId = old.authKeyId;
        const keyTokenId = (await rowOf(signup.id))?.keyTokenId ?? "";
        const live = async () => {
          const now = await identityKeyStanding(signup.key);
          return now?.is === "works" ? now.principal.organizationId : null;
        };
        return {
          signup,
          keyId,
          live,
          oldDevice: () =>
            db.identity.findUniqueOrThrow({ where: { id: old.identityId } }),
          signOut: () =>
            signOutDevices(
              {
                userId: old.userId,
                organizationIds: [old.organizationId],
                currentDeviceId: old.identityId,
              },
              { id: old.identityId },
              { userId: old.userId, userEmail: "", via: "device" },
            ),
          move: (tx: Parameters<typeof claimDeviceKeyInTx>[0]) =>
            claimDeviceKeyInTx(
              tx,
              {
                keyTokenId,
                fromOrganizationId: signup.organizationId,
                organizationId: ORG,
                userId: USER,
                deviceName: "build-box",
                manage: true,
              },
              new Date(),
            ),
        };
      };
      const signedOutIn = (organizationId: string) =>
        db.auditLog.count({
          where: { organizationId, resource: "device", action: "delete" },
        });

      // The claim first, the sign-out after it: the old device revokes no
      // key, so the sign-out is refused and undone. The key is the
      // person's, and works.
      const after = await crossed();
      await db.$transaction((tx) => after.move(tx));
      await expect(after.signOut()).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect((await after.oldDevice()).deletedAt).toBeNull();
      expect(await signedOutIn(after.signup.organizationId)).toBe(0);
      expect(await after.live()).toBe(ORG);

      // The sign-out first, the claim in the middle of it: the old device
      // is marked deleted, then the claim moves the key before the
      // sign-out reaches it. Crossed by construction: the claim holds the
      // key's row until the sign-out is parked on it.
      const during = await crossed();
      let signingOut: Promise<unknown> = Promise.resolve();
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM identity_auth_keys WHERE id = ${during.keyId} FOR UPDATE`;
        signingOut = during.signOut().catch((error: unknown) => error);
        await waitForLockWaiters(db, {
          queryLike: "%UPDATE%identity_auth_keys%",
          timeoutMs: 2_000,
        });
        await during.move(tx);
      });
      expect(await signingOut).toMatchObject({ code: "CONFLICT" });
      expect((await during.oldDevice()).deletedAt).toBeNull();
      expect(await signedOutIn(during.signup.organizationId)).toBe(0);
      expect(await during.live()).toBe(ORG);

      // The call made again is let in as the person's device, and signs
      // that one out: the key stops.
      const again = await call("DELETE", "/me/device", undefined, {
        bearer: during.signup.key,
      });
      expect(again.status).toBe(204);
      expect(await during.live()).toBeNull();
      expect(await signedOutIn(ORG)).toBe(1);

      // With no claim, a device signs itself out as ever.
      const alone = await crossed();
      await expect(alone.signOut()).resolves.toBe(1);
      expect(await alone.live()).toBeNull();
      expect((await alone.oldDevice()).deletedAt).not.toBeNull();
    });

    it("deletes its sign-up: the account, the key and the link stop at once", async () => {
      const signup = await start();
      const kept = await start();
      const res = await call("DELETE", "/signups/me", undefined, {
        bearer: signup.key,
      });
      expect(res.status).toBe(204);
      expect(await rowOf(signup.id)).toBeNull();
      expect(await organizationOf(signup.organizationId)).toBeNull();
      expect(
        await db.user.count({
          where: { externalAuthId: `signup-${signup.id}` },
        }),
      ).toBe(0);
      expect((await me(signup.key)).status).toBe(401);
      expect((await lookUp(signup.claimToken)).status).toBe(404);
      expect((await claim(signup)).status).toBe(404);
      // Its neighbour is untouched.
      expect((await me(kept.key)).status).toBe(200);
    });
  });

  describe("the claim page's reads", () => {
    it("shows a sign-up by its link, and marks it opened once", async () => {
      const signup = await start({
        name: "build-box",
        kind: "claude",
        services: ["github", "api.stripe.com"],
        email: emailOf(USER),
        useOnly: true,
      });
      const res = await lookUp(signup.claimToken);
      expect(res.status).toBe(200);
      expect(res.cacheControl).toBe("no-store");
      expect(bodyOf(res)).toMatchObject({
        id: signup.id,
        status: "unclaimed",
        name: "build-box",
        kind: "claude",
        useOnly: true,
        // The code of the link, for the person to compare.
        code: signup.code,
        email: "s***@example.com",
        services: [
          { name: "github", kind: "app" },
          { name: "api.stripe.com", kind: "host" },
        ],
        claimedAt: null,
        claimedBy: null,
      });
      // Never a token, and never the key.
      expect(res.text).not.toContain("oc_");
      const opened = (await rowOf(signup.id))?.openedAt;
      expect(opened).toBeInstanceOf(Date);
      // The agent reads that its person came.
      expect(bodyOf(await me(signup.key)).openedAt).toBe(opened?.toISOString());
      // A second look does not move the mark.
      await lookUp(signup.claimToken);
      expect((await rowOf(signup.id))?.openedAt).toEqual(opened);
    });

    it("answers 404 alike for a token of nothing and one whose week is over", async () => {
      const signup = await start();
      const nothing = await lookUp(`oc_claim_${"a".repeat(43)}`);
      await db.signup.update({
        where: { id: signup.id },
        data: { expiresAt: new Date(Date.now() - MINUTE) },
      });
      const over = await lookUp(signup.claimToken);
      expect(refusal(nothing)).toEqual(refusal(over));
      expect(refusal(over)).toMatchObject({ status: 404, code: "not_found" });
      // An ended one is not marked opened.
      expect((await rowOf(signup.id))?.openedAt).toBeNull();
    });

    it("finds a bound sign-up by its code, for its own address only", async () => {
      const signup = await start({ email: emailOf(USER) });
      const unbound = await start();

      const found = await verify(signup.code);
      expect(found.status).toBe(200);
      expect(bodyOf(found)).toMatchObject({ id: signup.id, code: signup.code });
      // With or without its dash, in any case.
      expect(
        (await verify(signup.code.replace("-", "").toLowerCase())).status,
      ).toBe(200);
      expect((await rowOf(signup.id))?.openedAt).toBeInstanceOf(Date);

      // Another person, and a sign-up bound to no address: nothing found.
      const answers = [
        await verify(signup.code, { user: OTHER, org: OTHER_ORG }),
        await verify(unbound.code),
        await verify(wrongCode(1)),
      ];
      for (const answer of answers) {
        expect(refusal(answer)).toMatchObject({
          status: 404,
          code: "not_found",
        });
      }
      // A page of another origin, and a key, are refused before the code.
      expect(
        (
          await verify(signup.code, {
            user: USER,
            headers: { origin: "https://elsewhere.example" },
          })
        ).status,
      ).toBe(403);
      expect((await verify(signup.code, {})).status).toBe(401);
      expect(
        refusal(await verify(signup.code, { bearer: signup.key })),
      ).toMatchObject({ status: 403, code: "forbidden" });
    });

    // The claim page has no organization in its address, so its code form
    // names none. On the hosted build such a call gets no default one. The
    // code is found by the person's address alone, so it needs none.
    it("finds a sign-up by its code for a person who names no organization, where there is no default one", async () => {
      const signup = await start({ email: emailOf(USER) });
      build.defaultOrganization = false;
      try {
        const found = await verify(signup.code, { user: USER, org: null });
        expect(found.status).toBe(200);
        expect(bodyOf(found)).toMatchObject({
          id: signup.id,
          code: signup.code,
        });
        // The same fences as with an organization named: another person
        // finds nothing, a wrong code is counted, and a key is refused.
        expect(
          refusal(await verify(signup.code, { user: OTHER, org: null })),
        ).toMatchObject({ status: 404, code: "not_found" });
        expect((await verify(signup.code, { org: null })).status).toBe(401);
        expect(
          refusal(await verify(signup.code, { bearer: signup.key })),
        ).toMatchObject({ status: 403, code: "forbidden" });
        for (let n = 0; n < 5; n += 1) {
          expect(
            (await verify(wrongCode(n), { user: USER, org: null })).status,
          ).toBe(404);
        }
        expect(
          refusal(await verify(signup.code, { user: USER, org: null })),
        ).toMatchObject({ status: 429, code: "rate_limited" });
        // The claim is made into an organization: with none named it is
        // not a signed-in call there, and the link's own claim still works.
        expect((await claim(signup, { user: USER, org: null })).status).toBe(
          401,
        );
        expect((await rowOf(signup.id))?.status).toBe("unclaimed");
        expect((await claim(signup)).status).toBe(200);
      } finally {
        build.defaultOrganization = true;
      }
    });

    it("locks a person's code field after 5 wrong codes, and never the right person", async () => {
      const signup = await start({ email: emailOf(USER) });
      for (let n = 0; n < 5; n += 1) {
        expect((await verify(wrongCode(n))).status).toBe(404);
      }
      const locked = await verify(signup.code);
      expect(refusal(locked)).toMatchObject({
        status: 429,
        code: "rate_limited",
      });
      expect(Number(locked.retryAfter)).toBeGreaterThan(0);
      expect(Number(locked.retryAfter)).toBeLessThanOrEqual(15 * 60);
      // The claim by code is behind the same lock.
      expect((await claimByCode(signup)).status).toBe(429);
      // The lock is the person's: the link still claims.
      expect((await claim(signup)).status).toBe(200);
    });
  });

  describe("the claim", () => {
    it("moves the agent's key into the person's organization and deletes the unclaimed account", async () => {
      const signup = await start({ name: "build-box", services: ["github"] });
      const keyBefore = await db.identityAuthKey.findFirstOrThrow({
        where: { organizationId: signup.organizationId },
      });

      const res = await claim(signup);
      expect(res.status).toBe(200);
      const claimed = bodyOf(res);
      expect(claimed).toMatchObject({
        id: signup.id,
        status: "claimed",
        organizationId: ORG,
        vaultId: VAULT,
        claimedAs: "device",
        manages: true,
        replaceKey: false,
        services: [
          { name: "github", kind: "app", label: "GitHub", state: "asked" },
        ],
      });
      expect(res.text).not.toContain("oc_");

      // The same key row, now on a device of the person, with their rights.
      const key = await db.identityAuthKey.findUniqueOrThrow({
        where: { id: keyBefore.id },
        include: { identity: true },
      });
      expect(key.secretHash).toBe(keyBefore.secretHash);
      expect(key.organizationId).toBe(ORG);
      expect(key.permissions).toEqual(["manage"]);
      expect(key.identity.userId).toBe(USER);
      expect(key.identity.name).toBe("build-box");
      expect(key.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 89 * DAY);

      // The unclaimed account is gone, whole.
      expect(await organizationOf(signup.organizationId)).toBeNull();
      expect(
        await db.user.count({
          where: { externalAuthId: `signup-${signup.id}` },
        }),
      ).toBe(0);
      // The row says who, where, and forgets what it no longer needs.
      const row = await rowOf(signup.id);
      expect(row).toMatchObject({
        status: "claimed",
        claimedByUserId: USER,
        claimedOrganizationId: ORG,
        claimedVaultId: VAULT,
        claimedAs: "device",
        replaceKeyId: null,
        organizationId: null,
        placeholderUserId: null,
        emailHash: null,
        emailMasked: null,
      });
      // Kept 30 days from the claim.
      expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * DAY);

      // The agent's key now reads where it works.
      const mine = bodyOf(await me(signup.key));
      expect(mine).toMatchObject({
        status: "claimed",
        expiresAt: null,
        claimedBy: "s***@example.com",
        manages: true,
        organizationId: ORG,
        vaultId: VAULT,
        email: null,
      });
      expect(mine.identity).toEqual({
        id: key.identityId,
        kind: "device",
        name: "build-box",
      });
    });

    it("claims all the same when the first-run mark fails, and says so in the log", async () => {
      firstRun.fails = true;
      const signup = await start();
      expect((await claim(signup)).status).toBe(200);
      expect((await rowOf(signup.id))?.status).toBe("claimed");
      expect(
        logLines.filter((line) =>
          line.includes("the first-run steps were not marked done"),
        ),
      ).toHaveLength(1);
    });

    it("never lets a sign-up that asked for use only manage, and a person may say no", async () => {
      const useOnly = await start({ useOnly: true });
      expect(bodyOf(await claim(useOnly)).manages).toBe(false);
      expect(bodyOf(await me(useOnly.key)).manages).toBe(false);

      const refused = await start();
      expect(
        bodyOf(await claim(refused, { user: USER }, { manage: false })).manages,
      ).toBe(false);
      const keys = await db.identityAuthKey.findMany({
        where: { organizationId: ORG },
        select: { permissions: true },
      });
      expect(keys).toEqual([{ permissions: [] }, { permissions: [] }]);
    });

    it("writes its audit rows in the person's organization, with no secret", async () => {
      const signup = await start({ email: emailOf(USER) });
      expect((await claim(signup)).status).toBe(200);
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG },
        orderBy: { createdAt: "asc" },
        select: {
          userId: true,
          action: true,
          resource: true,
          workspaceId: true,
          metadata: true,
        },
      });
      expect(rows.map((r) => `${r.action} ${r.resource}`).sort()).toEqual([
        "create device",
        "create device-key",
        "update signup",
      ]);
      expect(rows.every((r) => r.userId === USER)).toBe(true);
      const claimRow = rows.find((r) => r.resource === "signup");
      expect(claimRow?.workspaceId).toBe(VAULT);
      expect(claimRow?.metadata).toMatchObject({
        signupId: signup.id,
        vaultId: VAULT,
        manages: true,
        by: "link",
      });
      // No secret in what was stored or logged. The person's own address is
      // on their audit rows as who acted, as on every row of theirs: it is
      // in no row's details, and not in the sign-up's row.
      const kept = await everythingKept(signup.id);
      for (const secret of [signup.key, signup.claimToken, signup.code]) {
        expect(kept).not.toContain(secret);
      }
      const details = JSON.stringify([
        rows.map((r) => r.metadata),
        await rowOf(signup.id),
        logLines,
      ]);
      expect(details).not.toContain(emailOf(USER));
    });

    it("refuses what is not a live link, and claims nothing", async () => {
      const signup = await start();
      const wrongToken = {
        ...signup,
        claimToken: `oc_claim_${"a".repeat(43)}`,
      };
      const other = await start();

      const refused = [
        await claim(wrongToken),
        // Another sign-up's token.
        await claim({ id: signup.id, claimToken: other.claimToken }),
        // A sign-up that is not there.
        await claim({ id: `${P}none`, claimToken: signup.claimToken }),
        // A vault of another organization, and one the person cannot use.
        await claim(signup, { user: USER }, { vault: { id: OTHER_VAULT } }),
        await claim(signup, { user: MEMBER }),
      ];
      for (const answer of refused) {
        expect(refusal(answer)).toMatchObject({
          status: 404,
          code: "not_found",
        });
      }
      // A page of another origin, no sign-in, and a key.
      expect(
        (
          await claim(signup, {
            user: USER,
            headers: { origin: "https://elsewhere.example" },
          })
        ).status,
      ).toBe(403);
      expect((await claim(signup, {})).status).toBe(401);
      expect(
        refusal(await claim(signup, { bearer: signup.key })),
      ).toMatchObject({ status: 403, code: "forbidden" });
      // Exactly one proof.
      const both = await call(
        "POST",
        `/signups/${signup.id}/claim`,
        { claimToken: signup.claimToken, code: signup.code, ...DEVICE_CHOICE },
        { user: USER },
      );
      const neither = await call(
        "POST",
        `/signups/${signup.id}/claim`,
        DEVICE_CHOICE,
        { user: USER },
      );
      // A machine never manages, and only a machine takes a name.
      const machineThatManages = await claim(
        signup,
        { user: USER },
        { as: "machine", manage: true },
      );
      const namedDevice = await claim(signup, { user: USER }, { name: "x" });
      for (const answer of [both, neither, machineThatManages, namedDevice]) {
        expect(answer.status).toBe(422);
      }
      // Its week over.
      await db.signup.update({
        where: { id: other.id },
        data: { expiresAt: new Date(Date.now() - MINUTE) },
      });
      expect((await claim(other)).status).toBe(404);

      for (const id of [signup.id, other.id]) {
        expect((await rowOf(id))?.status).toBe("unclaimed");
      }
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        0,
      );
      // And it is still there for the right claim.
      expect((await claim(signup)).status).toBe(200);
    });

    it("holds a bound sign-up for its address, and names it masked", async () => {
      const signup = await start({ email: emailOf(USER) });
      const res = await claim(
        signup,
        { user: OTHER, org: OTHER_ORG },
        { vault: { id: OTHER_VAULT } },
      );
      expect(refusal(res)).toEqual({
        status: 403,
        code: "forbidden",
        message:
          "This sign-up is for s***@example.com. Sign in with that address to claim it. An address you have not confirmed does not count.",
      });
      expect((await rowOf(signup.id))?.status).toBe("unclaimed");
      expect((await claim(signup)).status).toBe(200);
    });

    it("takes a bound sign-up only from a sign-in that proved its address", async () => {
      // A server whose sign-in is not its own: the session says whether the
      // address was proven. A provider may let a person change the address
      // on their account before they confirm it. Their sign-in then carries
      // an address it never proved.
      build.ownSignIn = false;
      const signup = await start({ email: emailOf(USER) });
      const unbound = await start();

      // The bound address, carried and not proven: no link and no code.
      signIn.proof = { emailVerified: false };
      expect(refusal(await claim(signup))).toEqual({
        status: 403,
        code: "forbidden",
        message:
          "This sign-up is for s***@example.com. Sign in with that address to claim it. An address you have not confirmed does not count.",
      });
      for (const answer of [
        await verify(signup.code),
        await claimByCode(signup),
      ]) {
        expect(refusal(answer)).toMatchObject({
          status: 404,
          code: "not_found",
        });
      }
      expect((await rowOf(signup.id))?.status).toBe("unclaimed");
      // A sign-up bound to no address asks for no proof: its link is all.
      expect((await claim(unbound)).status).toBe(200);

      // Proven by Google, whose sessions may carry no verified mark.
      signIn.proof = { federatedProvider: "Google" };
      expect((await verify(signup.code)).status).toBe(200);
      // Proven by a verified address.
      signIn.proof = { emailVerified: true };
      expect((await claim(signup)).status).toBe(200);
    });

    it("claims by the code, for the person the mail went to", async () => {
      const signup = await start({ email: emailOf(USER) });
      const tries = async (user: string) =>
        (
          await db.throttleCounter.findUnique({
            where: { key: `signup-code:${user}` },
          })
        )?.count;
      // Another person with the right code, into a vault of their own,
      // proves nothing: it is one wrong code of theirs.
      const stranger = await claimByCode(
        signup,
        { user: OTHER, org: OTHER_ORG },
        { vault: { id: OTHER_VAULT } },
      );
      expect(refusal(stranger)).toMatchObject({
        status: 404,
        code: "not_found",
      });
      expect(await tries(OTHER)).toBe(1);
      const wrong = await claimByCode({ id: signup.id, code: wrongCode(3) });
      expect(refusal(wrong)).toMatchObject({ status: 404, code: "not_found" });
      expect(await tries(USER)).toBe(1);
      expect((await rowOf(signup.id))?.status).toBe("unclaimed");
      expect(
        await db.identity.count({ where: { organizationId: OTHER_ORG } }),
      ).toBe(0);

      const res = await claimByCode(signup);
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toMatchObject({ organizationId: ORG, manages: true });
      const row = await db.auditLog.findFirst({
        where: { organizationId: ORG, resource: "signup" },
        select: { metadata: true },
      });
      expect(row?.metadata).toMatchObject({ by: "code" });
    });

    it("happens once when two claims arrive together", async () => {
      const signup = await start();
      const answers = await crossedOnRow(signup.id, [
        () => claim(signup),
        () => claim(signup, { user: USER }, { vault: { id: VAULT2 } }),
      ]);
      expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        1,
      );
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, resource: "signup" },
        }),
      ).toBe(1);
      const won = answers.find((a) => a.status === 200);
      expect((await rowOf(signup.id))?.claimedVaultId).toBe(
        won ? bodyOf(won).vaultId : null,
      );
    });

    it("is once: a second claim, a change and a delete are all refused", async () => {
      const signup = await start();
      expect((await claim(signup)).status).toBe(200);
      expect((await claim(signup)).status).toBe(404);
      expect(
        (
          await claim(
            signup,
            { user: OTHER, org: OTHER_ORG },
            { vault: { id: OTHER_VAULT } },
          )
        ).status,
      ).toBe(404);
      const asKey = { bearer: signup.key };
      expect(
        refusal(await call("PATCH", "/signups/me", { services: [] }, asKey)),
      ).toMatchObject({ status: 409, code: "conflict" });
      expect(
        refusal(await call("DELETE", "/signups/me", undefined, asKey)),
      ).toMatchObject({ status: 409, code: "conflict" });
      // The link still answers, and says who claimed.
      const looked = await lookUp(signup.claimToken);
      expect(looked.status).toBe(200);
      expect(bodyOf(looked)).toMatchObject({
        status: "claimed",
        expiresAt: null,
        claimedBy: "s***@example.com",
      });
      // The key still works: nothing of the person's was deleted.
      expect((await me(signup.key)).status).toBe(200);
      expect(await organizationOf(ORG)).not.toBeNull();
    });
  });

  describe("an agent on its own computer", () => {
    /** A sign-up on the agent's own computer. */
    const startAgent = (body: Record<string, unknown> = {}) =>
      start({ computer: "agent", ...body });

    /** Starts one agent session with `key` on `vault`: its status. */
    const startsOn = async (key: string, vault: string) =>
      (
        await call(
          "POST",
          "/agent-sessions",
          { vaultId: vault, services: "all", expiresIn: 3600 },
          { bearer: key },
        )
      ).status;

    it("signs up as a machine with an auth key, which never manages", async () => {
      const signup = await startAgent({ name: "Muse" });
      expect(signup.key).toMatch(AUTH_KEY_SHAPE);
      expect(signup.body).toMatchObject({
        computer: "agent",
        claimedAs: null,
        replaceKey: false,
        manages: false,
        identity: { kind: "machine", name: "Muse" },
      });
      const key = await db.identityAuthKey.findFirstOrThrow({
        where: { organizationId: signup.organizationId },
        include: { identity: true },
      });
      expect(key.permissions).toEqual([]);
      expect(key.identity).toMatchObject({
        vaultId: signup.vaultId,
        userId: null,
      });
      // Unclaimed, it ends with the account.
      expect(key.expiresAt?.toISOString()).toBe(signup.body.expiresAt);
      expect(await startsOn(signup.key, signup.vaultId)).toBe(201);
      // Use only is for a person's computer: a machine never manages.
      const res = await startCall({ computer: "agent", useOnly: true });
      expect(refusal(res)).toMatchObject({
        status: 422,
        code: "validation_failed",
      });
    });

    it("says whose computer it is, or signs up nothing", async () => {
      for (const body of [{}, { computer: "laptop" }, { computer: null }]) {
        const res = await call("POST", "/signups", body, {
          headers: fromAddress(freshAddress()),
        });
        expect(refusal(res)).toMatchObject({
          status: 422,
          code: "validation_failed",
        });
      }
      expect(await db.signup.count()).toBe(0);
    });

    it("is claimed as a machine on a vault the person manages, with a key that has no end", async () => {
      const signup = await startAgent({ name: "Muse", services: ["github"] });
      const before = await db.identityAuthKey.findFirstOrThrow({
        where: { organizationId: signup.organizationId },
      });
      const res = await claimAsMachine(signup);
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toMatchObject({
        status: "claimed",
        organizationId: ORG,
        vaultId: VAULT,
        claimedAs: "machine",
        manages: false,
        replaceKey: false,
        identity: { kind: "machine", name: "Muse" },
      });
      // The same key row, now on a machine of VAULT, connected by USER.
      const key = await db.identityAuthKey.findUniqueOrThrow({
        where: { id: before.id },
        include: { identity: true },
      });
      expect(key).toMatchObject({
        secretHash: before.secretHash,
        organizationId: ORG,
        permissions: [],
        expiresAt: null,
        revokedAt: null,
      });
      expect(key.identity).toMatchObject({
        organizationId: ORG,
        vaultId: VAULT,
        userId: null,
        name: "Muse",
        createdByUserId: USER,
      });
      expect(await organizationOf(signup.organizationId)).toBeNull();
      // Its audit rows are the ones making a machine and its key write.
      const rows = await db.auditLog.findMany({
        where: { organizationId: ORG },
        select: {
          userId: true,
          action: true,
          resource: true,
          workspaceId: true,
        },
      });
      expect(rows.map((r) => `${r.action} ${r.resource}`).sort()).toEqual([
        "create auth-key",
        "create identity",
        "update signup",
      ]);
      expect(
        rows.every((r) => r.userId === USER && r.workspaceId === VAULT),
      ).toBe(true);
      // It starts sessions on its vault, and on no other.
      expect(await startsOn(signup.key, VAULT)).toBe(201);
      expect(await startsOn(signup.key, VAULT2)).not.toBe(201);
      expect(bodyOf(await me(signup.key))).toMatchObject({
        status: "claimed",
        claimedAs: "machine",
        vaultId: VAULT,
        manages: false,
        identity: { id: key.identityId, kind: "machine", name: "Muse" },
      });
    });

    it("is a machine only on a vault the person manages", async () => {
      // MEMBER can use VAULT, and does not manage it.
      const { shareVaults } =
        await import("../../testing/membership-access-check.js");
      await shareVaults([
        { workspaceId: VAULT, userId: MEMBER, role: "member" },
      ]);
      const signup = await startAgent();
      expect(
        refusal(await claimAsMachine(signup, { id: VAULT }, { user: MEMBER })),
      ).toMatchObject({ status: 403, code: "forbidden" });
      expect((await rowOf(signup.id))?.status).toBe("unclaimed");
      // As their device, it is theirs to claim.
      expect(
        (await claim(signup, { user: MEMBER }, { manage: false })).status,
      ).toBe(200);
    });

    it("gets a vault of its own, and a free name, when the person asks", async () => {
      const first = await startAgent({ name: "Muse" });
      const second = await startAgent({ name: "Muse" });
      const told: unknown[] = [];
      const { initProductEvents } =
        await import("../../providers/hooks/product-events");
      initProductEvents({
        vaultCreated: (vault) => told.push(vault),
        serviceConnected: () => {},
        serviceReconnected: () => {},
        serviceConnectFailed: () => {},
      });
      const made = bodyOf(await claimAsMachine(first, { new: true }));
      const vault = await db.workspace.findUniqueOrThrow({
        where: { id: text(made, "vaultId") },
      });
      // The person who claimed made it.
      expect(vault).toMatchObject({
        organizationId: ORG,
        name: "Muse",
        createdByUserId: USER,
      });
      // A second one of the same name: the next free number, for the vault
      // and for the machine on it.
      const again = bodyOf(await claimAsMachine(second, { new: true }));
      expect(
        (
          await db.workspace.findUniqueOrThrow({
            where: { id: text(again, "vaultId") },
          })
        ).name,
      ).toBe("Muse (2)");
      const third = await startAgent({ name: "Muse" });
      const named = bodyOf(
        await claimAsMachine(third, { id: text(made, "vaultId") }),
      );
      expect(named.identity).toMatchObject({ name: "Muse (2)" });
      initProductEvents(null);
      // Told of the two vaults the claims made, for the person, and not of
      // the unclaimed accounts' own or of a vault that was there.
      expect(told).toEqual(
        [made, again].map((claimed) => ({
          userId: USER,
          vaultId: text(claimed, "vaultId"),
          origin: "claim",
        })),
      );
      // A member who claims into a new vault manages it: the machine there
      // is theirs to rename, pause and delete.
      const theirs = await startAgent({ name: "Rio" });
      const into = bodyOf(
        await claimAsMachine(theirs, { new: true }, { user: MEMBER }),
      );
      expect(
        bodyOf(
          await call("GET", `/vaults/${text(into, "vaultId")}`, undefined, {
            user: MEMBER,
          }),
        ),
      ).toMatchObject({ name: "Rio", canManage: true, createdByYou: true });
    });
  });

  describe("a claim of the other kind", () => {
    it("makes a machine of a person's computer, and its old key fetches the new one once", async () => {
      const signup = await start({ name: "build-box" });
      const res = await claimAsMachine(signup);
      expect(res.status).toBe(200);
      expect(bodyOf(res)).toMatchObject({
        claimedAs: "machine",
        replaceKey: true,
        manages: false,
        identity: { kind: "machine", name: "build-box" },
      });
      // The old key reads its sign-up, and is told to swap.
      expect(bodyOf(await me(signup.key))).toMatchObject({
        status: "claimed",
        computer: "person",
        claimedAs: "machine",
        replaceKey: true,
        identity: { kind: "machine" },
      });
      // It does nothing else.
      expect(
        (
          await call(
            "POST",
            "/agent-sessions",
            { vaultId: VAULT, services: "all" },
            { bearer: signup.key },
          )
        ).status,
      ).toBe(401);

      const fetched = await fetchNewKey(signup.key);
      expect(fetched.status).toBe(201);
      expect(fetched.cacheControl).toBe("no-store");
      const newKey = text(bodyOf(fetched), "key");
      expect(newKey).toMatch(AUTH_KEY_SHAPE);
      // The old key stops. The new one reads the sign-up, with nothing to swap.
      expect((await me(signup.key)).status).toBe(401);
      expect(bodyOf(await me(newKey))).toMatchObject({
        claimedAs: "machine",
        replaceKey: false,
      });
      expect(refusal(await fetchNewKey(newKey))).toMatchObject({
        status: 409,
        code: "conflict",
      });
      expect(
        (
          await call(
            "POST",
            "/agent-sessions",
            { vaultId: VAULT, services: "all", expiresIn: 3600 },
            { bearer: newKey },
          )
        ).status,
      ).toBe(201);
      // Nothing of either key was kept or logged as it is.
      const kept = await everythingKept(signup.id);
      for (const secret of [signup.key, newKey]) {
        expect(kept).not.toContain(secret);
      }
      expect((await rowOf(signup.id))?.replaceKeyId).toBeNull();
    });

    it("makes a device of an agent's own computer, with a device key", async () => {
      const signup = await start({ computer: "agent", name: "Muse" });
      expect(bodyOf(await claim(signup))).toMatchObject({
        claimedAs: "device",
        replaceKey: true,
        manages: true,
      });
      const fetched = await fetchNewKey(signup.key);
      expect(fetched.status).toBe(201);
      const newKey = text(bodyOf(fetched), "key");
      expect(newKey).toMatch(DEVICE_KEY_SHAPE);
      expect(bodyOf(await me(newKey))).toMatchObject({
        claimedAs: "device",
        manages: true,
        identity: { kind: "device", name: "Muse" },
      });
    });

    it("is refused for a key that was signed out, ran out or is gone, as a claim of the same kind is, and leaves nothing to fetch", async () => {
      const signedOut = async (signup: Started) => {
        const res = await call("DELETE", "/me/device", undefined, {
          bearer: signup.key,
        });
        expect(res.status).toBe(204);
      };
      const keyOf = async (signup: Started) => ({
        tokenId: (await rowOf(signup.id))?.keyTokenId ?? "",
      });
      const revoked = async (signup: Started) => {
        await db.identityAuthKey.update({
          where: await keyOf(signup),
          data: { revokedAt: new Date() },
        });
      };
      const ranOut = async (signup: Started) => {
        await db.identityAuthKey.update({
          where: await keyOf(signup),
          data: { expiresAt: new Date(Date.now() - MINUTE) },
        });
      };
      const gone = async (signup: Started) => {
        await db.identityAuthKey.delete({ where: await keyOf(signup) });
      };
      const asMachine = (signup: Started) => claimAsMachine(signup);
      const asDevice = (signup: Started) => claim(signup);
      const cases = [
        { computer: "person", end: signedOut, as: asMachine },
        { computer: "person", end: signedOut, as: asDevice },
        { computer: "person", end: ranOut, as: asMachine },
        { computer: "person", end: gone, as: asMachine },
        { computer: "agent", end: revoked, as: asDevice },
        { computer: "agent", end: revoked, as: asMachine },
        { computer: "agent", end: ranOut, as: asDevice },
        { computer: "agent", end: gone, as: asDevice },
      ];
      for (const { computer, end, as } of cases) {
        const signup = await start({ computer });
        await end(signup);
        expect(refusal(await as(signup))).toMatchObject({
          status: 404,
          code: "not_found",
        });
        const row = await rowOf(signup.id);
        expect(row?.status).toBe("unclaimed");
        expect(row?.replaceKeyId).toBeNull();
        expect((await fetchNewKey(signup.key)).status).toBe(401);
      }
      expect(await db.identity.count({ where: { organizationId: ORG } })).toBe(
        0,
      );
    });

    it("gives one key when two fetches arrive together", async () => {
      const signup = await start();
      expect((await claimAsMachine(signup)).status).toBe(200);
      const answers = await crossedOnRow(signup.id, [
        () => fetchNewKey(signup.key),
        () => fetchNewKey(signup.key),
      ]);
      // Both were let in with the old key: the second finds nothing left.
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    });

    it("answers 404 when the waiting key is gone, and 409 for a key that needs none", async () => {
      const signup = await start();
      expect((await claimAsMachine(signup)).status).toBe(200);
      const row = await rowOf(signup.id);
      await db.identityAuthKey.update({
        where: { id: row?.replaceKeyId ?? "" },
        data: { revokedAt: new Date() },
      });
      expect(refusal(await fetchNewKey(signup.key))).toMatchObject({
        status: 404,
        code: "not_found",
      });
      const plain = await start();
      expect(refusal(await fetchNewKey(plain.key))).toMatchObject({
        status: 409,
        code: "conflict",
      });
    });
  });

  describe("what agents asked for, on a vault", () => {
    const requested = (vault = VAULT, options: CallOptions = { user: USER }) =>
      call("GET", `/vaults/${vault}/requested-services`, undefined, options);

    /** The row of a sign-up a person claimed into VAULT. */
    const claimed = (n: number, services: string[], claimedAt: Date) => ({
      id: `${P}claimed-${String(n)}`,
      claimTokenHash: `${P}token-${String(n)}`,
      codeHash: `${P}code-${String(n)}`,
      keyTokenId: `${P}key-${String(n)}`,
      keySecretHash: "x",
      status: "claimed",
      services,
      claimedAt,
      claimedByUserId: USER,
      claimedOrganizationId: ORG,
      claimedVaultId: VAULT,
      expiresAt: new Date(Date.now() + 30 * DAY),
    });
    /** As many claimed sign-ups as one read takes, all asking the same. */
    const claimedPage = (first: number, services: string[], newest: number) =>
      Array.from({ length: CLAIMED_PAGE }, (_, i) =>
        claimed(first + i, services, new Date(newest - i * MINUTE)),
      );

    it("lists what was asked and is not there yet, newest first and each once", async () => {
      const first = await start({ services: ["github", "api.stripe.com"] });
      const second = await start({ services: ["linear", "github"] });
      const elsewhere = await start({ services: ["notion"] });
      // One nobody claimed: what it asked for is on no vault's list.
      await start({ services: ["slack"] });
      expect((await claim(first)).status).toBe(200);
      await db.signup.update({
        where: { id: first.id },
        data: { claimedAt: new Date(Date.now() - 2 * MINUTE) },
      });
      expect((await claim(second)).status).toBe(200);
      expect(
        (await claim(elsewhere, { user: USER }, { vault: { id: VAULT2 } }))
          .status,
      ).toBe(200);

      const res = await requested();
      expect(res.status).toBe(200);
      expect(namesIn(res)).toEqual(["linear", "github", "api.stripe.com"]);
      // Another vault lists its own, and an unclaimed sign-up lists nowhere.
      expect(namesIn(await requested(VAULT2))).toEqual(["notion"]);

      // A key for the asked host is made: it leaves the list, and the
      // agent's own read says connected.
      await connectStripe();
      expect(namesIn(await requested())).toEqual(["linear", "github"]);
      expect(bodyOf(await me(first.key)).services).toEqual([
        { name: "github", kind: "app", label: "GitHub", state: "asked" },
        { ...STRIPE, state: "connected" },
      ]);
    });

    it("finds a connected service however many the vault holds", async () => {
      const signup = await start({ services: [STRIPE.name] });
      expect((await claim(signup)).status).toBe(200);
      // The asked key is the vault's oldest, behind as many newer ones as
      // one read takes.
      await connectStripe(new Date(Date.now() - DAY));
      await db.secret.createMany({
        data: Array.from({ length: SERVICES_PAGE }, (_, i) =>
          keyRow(`fill-${String(i)}`, `fill-${String(i)}.example.com`),
        ),
      });
      expect(bodyOf(await me(signup.key)).services).toEqual([
        { ...STRIPE, state: "connected" },
      ]);
      expect(namesIn(await requested())).toEqual([]);
    });

    it("lists an older request behind many sign-ups that asked for what is connected", async () => {
      await connectStripe();
      // As many newer sign-ups as one read takes, all asking for the key
      // the vault has, and one older that asked for what it has not.
      await db.signup.createMany({
        data: [
          ...claimedPage(0, [STRIPE.name], Date.now()),
          claimed(CLAIMED_PAGE, ["linear"], new Date(Date.now() - DAY)),
        ],
      });
      expect(namesIn(await requested())).toEqual(["linear"]);
    });

    it("reads the vault's services once, however many sign-ups were claimed into it", async () => {
      const other = "api.example.com";
      await connectStripe();
      await db.secret.create({ data: keyRow("other", other) });
      // Three reads of claimed sign-ups, each with a name the ones before
      // it did not ask for: two keys the vault has, then an app it has not.
      await db.signup.createMany({
        data: [
          ...claimedPage(0, [STRIPE.name], Date.now()),
          ...claimedPage(CLAIMED_PAGE, [other], Date.now() - DAY),
          claimed(2 * CLAIMED_PAGE, ["linear"], new Date(Date.now() - 2 * DAY)),
        ],
      });
      vaultPages.read = 0;
      // The second key is found in what the first read brought.
      expect(namesIn(await requested())).toEqual(["linear"]);
      expect(vaultPages.read).toBe(1);
    });

    it("is read and cleared only by a person who can use the vault", async () => {
      const signup = await start({ services: ["github"] });
      expect((await claim(signup)).status).toBe(200);
      const clear = (vault: string, options: CallOptions) =>
        call(
          "DELETE",
          `/vaults/${vault}/requested-services`,
          undefined,
          options,
        );
      for (const [vault, options, status] of [
        [VAULT, { user: OTHER, org: OTHER_ORG }, 404],
        [VAULT, { user: MEMBER }, 403],
        [VAULT, {}, 401],
      ] as const) {
        expect((await requested(vault, options)).status).toBe(status);
        expect((await clear(vault, options)).status).toBe(status);
      }
      expect(bodyOf(await requested()).services).toHaveLength(1);

      // Clearing a vault with nothing asked changes and records nothing.
      expect((await clear(VAULT2, { user: USER })).status).toBe(204);
      const cleared = () =>
        db.auditLog.findMany({
          where: {
            organizationId: ORG,
            metadata: { path: ["requestedServicesCleared"], gte: 0 },
          },
          select: { workspaceId: true, userId: true, metadata: true },
        });
      expect(await cleared()).toEqual([]);

      expect((await clear(VAULT, { user: USER })).status).toBe(204);
      expect(bodyOf(await requested()).services).toEqual([]);
      expect(await cleared()).toEqual([
        {
          workspaceId: VAULT,
          userId: USER,
          metadata: { vaultId: VAULT, requestedServicesCleared: 1 },
        },
      ]);
      // Nothing else changed: the sign-up, its device and its key stay.
      expect((await me(signup.key)).status).toBe(200);
      // A later claim into the vault is listed again.
      const later = await start({ services: ["linear"] });
      expect((await claim(later)).status).toBe(200);
      expect(bodyOf(await requested()).services).toHaveLength(1);
    });
  });

  describe("the placeholder person", () => {
    it("is nobody to the count of accounts", async () => {
      const { registrationState } = await import("../registration.js");
      const { notSignupPlaceholder } = await import("../signup-placeholder.js");
      const people = await db.user.count({ where: notSignupPlaceholder });
      await start();
      await start();
      expect(await db.user.count({ where: notSignupPlaceholder })).toBe(people);
      expect(await db.user.count()).toBe(people + 2);
      // People are here: sign-ups made nobody the first account.
      expect((await registrationState()).firstAccount).toBe(false);
    });
  });
});
