import { randomBytes } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  backendPid,
  deferred,
  PG_PROOF_HOOK_TIMEOUT_MS,
  proofDatabaseUrl,
  waitForBlockedBy,
  waitForLockWaiters,
} from "../testing/pg-proof";
import { useOwnPool } from "../testing/pg-own-pool";
import { whileRefusingAuditRows } from "../testing/pg-refuse-audit-rows";

/**
 * A sign-in callback and a config change, overlapped on real PostgreSQL.
 *
 * The callback stores the tokens it minted only if the config that minted
 * them is still the one stored (`withUnchangedAppConfig`, which holds the
 * row FOR SHARE). A save of the vendor (group) config locks that row and
 * the per-app rows it replaces FOR UPDATE, before it deletes a connection.
 * Both orders must end with one winner and no deadlock:
 *
 * - callback first: the save waits for it, then sweeps what it stored;
 * - save first: the callback waits, then finds the config gone or changed
 *   and stores nothing.
 *
 * Also: the callback's hold is fenced to its tenant (another vault, or
 * another organization's own config, is refused), and a config change
 * and its audit row are one transaction.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const cache = vi.hoisted(() => ({ invalidate: vi.fn() }));
vi.mock("../lib/gateway-invalidate", () => ({
  flushGatewayCache: cache.invalidate,
}));

const url = proofDatabaseUrl();
const P = "acfg-race-";
const ORG = `${P}org`;
const WS = `${P}ws`;
const OTHER_WS = `${P}other-ws`;
const FOREIGN_ORG = `${P}foreign-org`;
const USER = `${P}user`;
const CONN = `${P}conn`;
const LEGACY = `${P}legacy-gmail`;
const scope = { workspaceId: WS, organizationId: ORG };
const signedInWith = { clientId: "legacy-client", clientSecret: "legacy-s" };

let db: typeof import("@onecli/db").db;
let release: () => Promise<void>;
let service: typeof import("./app-config-service");
let connections: typeof import("./connection-service");
let crypto: ReturnType<typeof import("../providers").getCrypto>;
let owner: typeof import("../lib/ciphertext-owners").ciphertextOwner;
let fields: import("../apps/types").OAuthConfigField[];

/** The workspace's pre-grouping Gmail client and one connection it minted. */
const seed = async () => {
  await db.appConfig.create({
    data: {
      id: LEGACY,
      workspaceId: WS,
      provider: "gmail",
      enabled: true,
      settings: { clientId: signedInWith.clientId },
      credentials: await crypto.encrypt(
        JSON.stringify({ clientSecret: signedInWith.clientSecret }),
        owner("appConfig", ORG, LEGACY),
      ),
    },
  });
  await db.appConnection.create({
    data: {
      id: CONN,
      workspaceId: WS,
      provider: "gmail",
      appConfigId: LEGACY,
      credentials: await crypto.encrypt(
        JSON.stringify({ access_token: "old" }),
        owner("appConnection", ORG, CONN),
      ),
    },
  });
};

/** An organization-owned Gmail client of `org`, signed in with `signedInWith`. */
const seedOrgConfig = async (org: string) => {
  const id = `${P}${org}-gmail`;
  await db.appConfig.create({
    data: {
      id,
      scope: "organization",
      organizationId: org,
      provider: "gmail",
      enabled: true,
      settings: { clientId: signedInWith.clientId },
      credentials: await crypto.encrypt(
        JSON.stringify({ clientSecret: signedInWith.clientSecret }),
        owner("appConfig", org, id),
      ),
    },
  });
  return id;
};

/** The new vendor client the save stores. */
const save = (audit?: () => import("./audit-service").AuditParams) =>
  service.upsertAppConfig(
    { workspaceId: WS },
    "gmail",
    { clientId: "group-client", clientSecret: "group-s" },
    fields,
    audit,
  );

/** The callback storing the tokens minted with the legacy client. */
const store = (tx: Parameters<typeof connections.reconnectConnection>[4]) =>
  connections.reconnectConnection(
    { workspaceId: WS },
    CONN,
    { access_token: "minted" },
    { appConfigId: LEGACY },
    tx,
  );

const configs = () =>
  db.appConfig.findMany({
    where: { workspaceId: WS },
    select: { id: true, provider: true },
    orderBy: { provider: "asc" },
  });

const asUser = {
  workspaceId: WS,
  userId: USER,
  userEmail: `${USER}@example.com`,
  action: "update" as const,
  resource: "app-config" as const,
  metadata: { provider: "gmail" },
};

const cleanup = async () => {
  await db.auditLog.deleteMany({ where: { userId: USER } });
  await db.appConnection.deleteMany({
    where: { workspaceId: { in: [WS, OTHER_WS] } },
  });
  await db.appConfig.deleteMany({
    where: {
      OR: [
        { workspaceId: { in: [WS, OTHER_WS] } },
        { organizationId: { in: [ORG, FOREIGN_ORG] } },
      ],
    },
  });
};

beforeAll(async () => {
  if (!url) return;
  // Three transactions overlap at most (callback, save, the test's own).
  ({ db, release } = await useOwnPool(url, 4));
  (await import("../testing/build-capabilities")).installTestCapabilities(
    false,
  );
  process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
  (await import("../edition-defaults")).ensureEditionDefaults();
  crypto = (await import("../providers")).getCrypto();
  owner = (await import("../lib/ciphertext-owners")).ciphertextOwner;
  service = await import("./app-config-service");
  connections = await import("./connection-service");
  fields = (await import("../apps/registry")).getApp("gmail")!.configurable!
    .fields;
  await cleanup();
  await db.organization.createMany({
    data: [
      { id: ORG, name: ORG, slug: ORG },
      { id: FOREIGN_ORG, name: FOREIGN_ORG, slug: FOREIGN_ORG },
    ],
    skipDuplicates: true,
  });
  await db.workspace.createMany({
    data: [
      { id: WS, name: WS, organizationId: ORG },
      { id: OTHER_WS, name: OTHER_WS, organizationId: ORG },
    ],
    skipDuplicates: true,
  });
  await db.user.createMany({
    data: [
      {
        id: USER,
        email: asUser.userEmail,
        externalAuthId: `${USER}-auth`,
        name: USER,
      },
    ],
    skipDuplicates: true,
  });
  await db.organizationMember.createMany({
    data: [
      {
        organizationId: ORG,
        userId: USER,
        userEmail: asUser.userEmail,
        role: "owner",
      },
    ],
    skipDuplicates: true,
  });
}, PG_PROOF_HOOK_TIMEOUT_MS);

afterEach(async () => {
  cache.invalidate.mockClear();
  if (url) await cleanup();
});

afterAll(async () => {
  if (!url) return;
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
  await db.workspace.deleteMany({ where: { id: { in: [WS, OTHER_WS] } } });
  await db.organization.deleteMany({
    where: { id: { in: [ORG, FOREIGN_ORG] } },
  });
  await release();
}, PG_PROOF_HOOK_TIMEOUT_MS);

describe.skipIf(!url)("sign-in callback vs config change", () => {
  it("callback first: the save waits for it, then sweeps what it stored (no deadlock)", async () => {
    await seed();
    const held = deferred();
    const mayWrite = deferred();
    let pid = 0;
    const signIn = service.withUnchangedAppConfig(
      scope,
      LEGACY,
      signedInWith,
      fields,
      async (tx) => {
        pid = await backendPid(tx);
        held.release();
        await mayWrite.promise;
        return store(tx);
      },
    );
    await held.promise;
    const saved = save();
    try {
      // The save waits on the callback's hold of the legacy row, before it
      // has deleted (and so locked) the connection the callback writes.
      await waitForBlockedBy(db, pid);
    } finally {
      mayWrite.release();
    }
    const [signedIn, savedResult] = await Promise.allSettled([signIn, saved]);
    expect(signedIn.status).toBe("fulfilled");
    expect(savedResult).toMatchObject({
      status: "fulfilled",
      value: { provider: "google" },
    });
    expect(
      await db.appConnection.findUnique({ where: { id: CONN } }),
    ).toBeNull();
    expect(await configs()).toEqual([
      { id: expect.any(String), provider: "google" },
    ]);
  });

  it("save first: the callback waits, then stores nothing", async () => {
    await seed();
    // Hold the connection so the save stops in its sweep, after it has
    // locked the config rows.
    const holding = deferred();
    const letGo = deferred();
    const hold = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM app_connections WHERE id = ${CONN} FOR UPDATE`;
        holding.release();
        await letGo.promise;
      },
      { timeout: PG_PROOF_HOOK_TIMEOUT_MS },
    );
    await holding.promise;
    const saved = save();
    await waitForLockWaiters(db, { queryLike: "%DELETE%app_connections%" });
    const write = vi.fn();
    const signIn = service.withUnchangedAppConfig(
      scope,
      LEGACY,
      signedInWith,
      fields,
      write,
    );
    try {
      await waitForLockWaiters(db, { queryLike: "%FOR SHARE%" });
    } finally {
      letGo.release();
    }
    await hold;
    await expect(saved).resolves.toMatchObject({ provider: "google" });
    await expect(signIn).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
    expect(
      await db.appConnection.findUnique({ where: { id: CONN } }),
    ).toBeNull();
  });

  it("refuses a config row of another tenant", async () => {
    await seed();
    const write = vi.fn();
    await expect(
      service.withUnchangedAppConfig(
        { workspaceId: OTHER_WS, organizationId: ORG },
        LEGACY,
        signedInWith,
        fields,
        write,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
  });

  it("refuses another organization's config, from the org and from its vault", async () => {
    const foreign = await seedOrgConfig(FOREIGN_ORG);
    const write = vi.fn(async () => "stored");
    for (const asTenant of [{ organizationId: ORG }, scope]) {
      await expect(
        service.withUnchangedAppConfig(
          asTenant,
          foreign,
          signedInWith,
          fields,
          write,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }
    expect(write).not.toHaveBeenCalled();
    // The control: the same settings on this organization's own row store.
    const own = await seedOrgConfig(ORG);
    await expect(
      service.withUnchangedAppConfig(
        { organizationId: ORG },
        own,
        signedInWith,
        fields,
        write,
      ),
    ).resolves.toBe("stored");
  });

  it("refuses a changed secret and stores with the unchanged one", async () => {
    await seed();
    const write = vi.fn(async () => "stored");
    await expect(
      service.withUnchangedAppConfig(
        scope,
        LEGACY,
        { ...signedInWith, clientSecret: "other" },
        fields,
        write,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(write).not.toHaveBeenCalled();
    await expect(
      service.withUnchangedAppConfig(
        scope,
        LEGACY,
        signedInWith,
        fields,
        write,
      ),
    ).resolves.toBe("stored");
  });
});

describe.skipIf(!url)("a config change and its audit row", () => {
  const refuse = <T>(work: () => Promise<T>) =>
    whileRefusingAuditRows(
      db,
      "acfg_race_refuse_audit",
      `NEW.user_id = '${USER}'`,
      work,
    );
  const audits = () => db.auditLog.count({ where: { userId: USER } });

  it("saves with its row, and not at all when the row is refused", async () => {
    await seed();
    await expect(refuse(() => save(() => asUser))).rejects.toThrow();
    expect(await configs()).toEqual([{ id: LEGACY, provider: "gmail" }]);
    expect(
      await db.appConnection.findUnique({ where: { id: CONN } }),
    ).not.toBeNull();
    expect(await audits()).toBe(0);
    await save(() => asUser);
    expect(await configs()).toEqual([
      { id: expect.any(String), provider: "google" },
    ]);
    expect(await audits()).toBe(1);
  });

  it("toggles and deletes only with their rows", async () => {
    await seed();
    const toggle = () =>
      service.toggleAppConfigEnabled(
        { workspaceId: WS },
        "gmail",
        false,
        () => ({
          ...asUser,
          metadata: { provider: "gmail", enabled: false },
        }),
      );
    const remove = () =>
      service.deleteAppConfig({ workspaceId: WS }, "gmail", () => ({
        ...asUser,
        action: "delete" as const,
      }));
    await expect(refuse(toggle)).rejects.toThrow();
    await expect(refuse(remove)).rejects.toThrow();
    expect(
      await db.appConfig.findUnique({
        where: { id: LEGACY },
        select: { enabled: true },
      }),
    ).toEqual({ enabled: true });
    expect(
      await db.appConnection.findUnique({ where: { id: CONN } }),
    ).not.toBeNull();
    expect(await audits()).toBe(0);
    await toggle();
    await remove();
    expect(await configs()).toEqual([]);
    expect(await audits()).toBe(2);
  });
});
