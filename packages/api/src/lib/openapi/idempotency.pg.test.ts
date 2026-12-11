import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { deferred, proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * Idempotency keys over real PostgreSQL: the unique index is what makes the
 * first call win, so only a real database proves replay, in flight and the
 * fences. A test-only router stands in for a create.
 *
 * Run: POLICY_PROOF_DATABASE_URL=<migrated db> pnpm exec vitest run --project pg idempotency
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type IdemModule = typeof import("./idempotency.js");
type Hono = import("hono").Hono<import("../../types.js").ApiEnv>;

let db: Db;
let idem: IdemModule;
let app: Hono;

// Unique per run: the proof database is shared with other suites.
const P = `idem-${randomUUID().slice(0, 8)}-`;
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const USER = `${P}user`;
const KEY_1 = `oc_org_${P}one`;
const KEY_2 = `oc_org_${P}two`;

/** How many times each handler body ran. */
const runs = { create: 0, other: 0, boom: 0, slow: 0, secret: 0 };
const resetRuns = () => {
  runs.create = 0;
  runs.other = 0;
  runs.boom = 0;
  runs.slow = 0;
  runs.secret = 0;
};
let slowGate = deferred();
let slowEntered = deferred();

const call = (
  path: string,
  body: unknown,
  opts: { org?: string; key?: string; bearer?: string } = {},
) => {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-test-org": opts.org ?? ORG_A,
    "x-test-user": USER,
    authorization: `Bearer ${opts.bearer ?? KEY_1}`,
  };
  if (opts.key !== undefined) headers["Idempotency-Key"] = opts.key;
  return app.request(`/v2${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
};

const rowsFor = (key: string) =>
  db.idempotencyKey.findMany({
    where: { key, organizationId: { in: [ORG_A, ORG_B] } },
  });

/** The principal id the middleware stores for an API key (its hash). */
const principalFor = async (bearer: string) => {
  const { createHash } = await import("node:crypto");
  return `key:${createHash("sha256").update(bearer).digest("hex")}`;
};

/** A row whose first call died: no status, created past the cutoff. */
const seedAbandoned = async (key: string, route = "/things") =>
  db.idempotencyKey.create({
    data: {
      organizationId: ORG_A,
      principalId: await principalFor(KEY_1),
      key,
      method: "post",
      route,
      requestHash: idem.requestHash('{"n":1}', `/v2${route}`),
      createdAt: new Date(Date.now() - idem.IN_FLIGHT_CUTOFF_MS - 1_000),
      expiresAt: new Date(Date.now() + idem.IDEMPOTENCY_TTL_MS),
    },
  });

describe.skipIf(!PROOF_URL)("idempotency keys (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    // The request hash is keyed from the server's secret.
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    ({ db } = await import("@onecli/db"));
    idem = await import("./idempotency.js");
    const { Hono } = await import("hono");
    const { createMiddleware } = await import("hono/factory");
    const { v2NotFound, v2ErrorHandler } = await import("./route.js");

    // Stands in for auth(): the org and user come from test headers.
    const fakeAuth = createMiddleware<import("../../types.js").ApiEnv>(
      async (c, next) => {
        c.set("auth", {
          userId: c.req.header("x-test-user") ?? "",
          userEmail: "user@example.invalid",
          organizationId: c.req.header("x-test-org") ?? "",
          scope: "organization",
        });
        await next();
      },
    );

    const v2: Hono = new Hono();
    v2.onError(v2ErrorHandler);
    v2.post(
      "/things",
      fakeAuth,
      idem.idempotency("post", "/things", "accept"),
      async (c) => {
        runs.create += 1;
        const body: unknown = await c.req.json();
        return c.json({ id: `thing-${runs.create}`, body }, 201);
      },
    );
    v2.post(
      "/others",
      fakeAuth,
      idem.idempotency("post", "/others", "accept"),
      (c) => {
        runs.other += 1;
        return c.json({ ok: true }, 201);
      },
    );
    // One declared route, many path values: the key must not cross them.
    v2.post(
      "/boxes/:id/things",
      fakeAuth,
      idem.idempotency("post", "/boxes/{id}/things", "accept"),
      (c) => {
        runs.create += 1;
        return c.json({ box: c.req.param("id"), n: runs.create }, 201);
      },
    );
    v2.post(
      "/invalid",
      fakeAuth,
      idem.idempotency("post", "/invalid", "accept"),
      (c) => c.json({ error: "bad" }, 400),
    );
    v2.post(
      "/boom",
      fakeAuth,
      idem.idempotency("post", "/boom", "accept"),
      (c) => {
        runs.boom += 1;
        return c.json({ error: "down" }, 503);
      },
    );
    v2.post(
      "/busy",
      fakeAuth,
      idem.idempotency("post", "/busy", "accept"),
      (c) => {
        runs.other += 1;
        return c.json({ error: "later" }, 429);
      },
    );
    v2.post(
      "/slow",
      fakeAuth,
      idem.idempotency("post", "/slow", "accept"),
      async (c) => {
        runs.slow += 1;
        slowEntered.release();
        await slowGate.promise;
        return c.json({ ok: true }, 201);
      },
    );
    v2.post(
      "/secret",
      fakeAuth,
      idem.idempotency("post", "/secret", "refuse"),
      (c) => {
        runs.secret += 1;
        return c.json({ token: "shown-once" }, 201);
      },
    );
    const outer: Hono = new Hono();
    outer.route("/v2", v2);
    outer.all("/v2/*", v2NotFound);
    app = outer;
  });

  beforeEach(async () => {
    resetRuns();
    slowGate = deferred();
    slowEntered = deferred();
    await db.idempotencyKey.deleteMany({
      where: { organizationId: { in: [ORG_A, ORG_B] } },
    });
  });

  afterAll(async () => {
    await db.idempotencyKey.deleteMany({
      where: { organizationId: { in: [ORG_A, ORG_B] } },
    });
  });

  it("runs normally without the header and stores nothing", async () => {
    const res = await call("/things", { name: "a" });
    expect(res.status).toBe(201);
    expect(
      await db.idempotencyKey.count({ where: { organizationId: ORG_A } }),
    ).toBe(0);
  });

  it("replays the stored answer for the same key and body", async () => {
    const first = await call("/things", { a: 1, b: 2 }, { key: "k-replay" });
    expect(first.status).toBe(201);
    const firstBody: unknown = await first.json();
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();

    // Same body with keys in another order: the same canonical request.
    const again = await call("/things", { b: 2, a: 1 }, { key: "k-replay" });
    expect(again.status).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await again.json()).toEqual(firstBody);
    expect(runs.create).toBe(1);

    const [row] = await rowsFor("k-replay");
    expect(row?.route).toBe("/things");
    expect(row?.method).toBe("post");
    expect(row?.status).toBe(201);
    expect(row?.principalId).not.toContain(KEY_1);
    // The stored hash is keyed: not the plain SHA-256 of the request, so
    // the table alone cannot confirm a guessed body.
    const { createHash } = await import("node:crypto");
    const material = JSON.stringify({
      target: "/v2/things",
      body: JSON.stringify({ a: 1, b: 2 }),
    });
    expect(row?.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.requestHash).not.toBe(
      createHash("sha256").update(material).digest("hex"),
    );
  });

  it("stores a 4xx and replays it", async () => {
    const first = await call("/invalid", {}, { key: "k-4xx" });
    expect(first.status).toBe(400);
    const again = await call("/invalid", {}, { key: "k-4xx" });
    expect(again.status).toBe(400);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("answers idempotency_conflict for another body", async () => {
    await call("/things", { name: "a" }, { key: "k-body" });
    const res = await call("/things", { name: "b" }, { key: "k-body" });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code: "idempotency_conflict" } });
    expect(runs.create).toBe(1);
  });

  it("answers idempotency_conflict for another route", async () => {
    await call("/things", { name: "a" }, { key: "k-route" });
    const res = await call("/others", { name: "a" }, { key: "k-route" });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      error: { code: "idempotency_conflict" },
    });
    expect(runs.other).toBe(0);
  });

  it("answers idempotency_conflict for another path value under one route", async () => {
    const first = await call("/boxes/a/things", { n: 1 }, { key: "k-path" });
    expect(first.status).toBe(201);
    const other = await call("/boxes/b/things", { n: 1 }, { key: "k-path" });
    expect(other.status).toBe(422);
    expect(await other.json()).toMatchObject({
      error: { code: "idempotency_conflict" },
    });
    expect(runs.create).toBe(1);
    const again = await call("/boxes/a/things", { n: 1 }, { key: "k-path" });
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await again.json()).toMatchObject({ box: "a" });
  });

  it("answers 409 conflict while the first call is still running", async () => {
    const first = call("/slow", { n: 1 }, { key: "k-slow" });
    await slowEntered.promise;
    const second = await call("/slow", { n: 1 }, { key: "k-slow" });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "conflict" } });
    slowGate.release();
    expect((await first).status).toBe(201);
    expect(runs.slow).toBe(1);
    const replay = await call("/slow", { n: 1 }, { key: "k-slow" });
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
  });

  it("keeps a fresh in-flight row: still 409", async () => {
    await db.idempotencyKey.create({
      data: {
        organizationId: ORG_A,
        principalId: await principalFor(KEY_1),
        key: "k-fresh",
        method: "post",
        route: "/things",
        requestHash: idem.requestHash('{"n":1}', "/v2/things"),
        createdAt: new Date(Date.now() - idem.IN_FLIGHT_CUTOFF_MS + 30_000),
        expiresAt: new Date(Date.now() + idem.IDEMPOTENCY_TTL_MS),
      },
    });
    const res = await call("/things", { n: 1 }, { key: "k-fresh" });
    expect(res.status).toBe(409);
    expect(runs.create).toBe(0);
  });

  it("reclaims an in-flight row older than the cutoff, and runs once", async () => {
    await seedAbandoned("k-dead");
    const res = await call("/things", { n: 1 }, { key: "k-dead" });
    expect(res.status).toBe(201);
    expect(res.headers.get("Idempotent-Replayed")).toBeNull();
    expect(runs.create).toBe(1);
    const [row] = await rowsFor("k-dead");
    expect(row?.status).toBe(201);
    const again = await call("/things", { n: 1 }, { key: "k-dead" });
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(runs.create).toBe(1);
  });

  it("two racing reclaims run the handler once", async () => {
    await seedAbandoned("k-race", "/slow");
    const first = call("/slow", { n: 1 }, { key: "k-race" });
    const second = call("/slow", { n: 1 }, { key: "k-race" });
    await slowEntered.promise;
    // The winner is held inside the handler, so whichever settles now lost.
    const loser = await Promise.race([first, second]);
    expect(loser.status).toBe(409);
    slowGate.release();
    const statuses = (await Promise.all([first, second]))
      .map((r) => r.status)
      .sort();
    expect(statuses).toEqual([201, 409]);
    expect(runs.slow).toBe(1);
    expect(await rowsFor("k-race")).toHaveLength(1);
  });

  it("never lets two organizations meet on one key string", async () => {
    const a = await call("/things", { name: "a" }, { key: "k-shared" });
    const b = await call(
      "/things",
      { name: "other" },
      { key: "k-shared", org: ORG_B },
    );
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers.get("Idempotent-Replayed")).toBeNull();
    expect(runs.create).toBe(2);
    expect(await rowsFor("k-shared")).toHaveLength(2);
  });

  it("never lets two principals in one organization meet", async () => {
    await call("/things", { name: "a" }, { key: "k-two" });
    const other = await call(
      "/things",
      { name: "a" },
      { key: "k-two", bearer: KEY_2 },
    );
    expect(other.status).toBe(201);
    expect(other.headers.get("Idempotent-Replayed")).toBeNull();
    expect(runs.create).toBe(2);
  });

  it("does not store a 5xx, so a retry runs again", async () => {
    expect((await call("/boom", {}, { key: "k-5xx" })).status).toBe(503);
    expect(await rowsFor("k-5xx")).toHaveLength(0);
    expect((await call("/boom", {}, { key: "k-5xx" })).status).toBe(503);
    expect(runs.boom).toBe(2);
  });

  it("does not store a 429, so a retry runs again", async () => {
    expect((await call("/busy", {}, { key: "k-429" })).status).toBe(429);
    expect(await rowsFor("k-429")).toHaveLength(0);
    const again = await call("/busy", {}, { key: "k-429" });
    expect(again.headers.get("Idempotent-Replayed")).toBeNull();
    expect(runs.other).toBe(2);
  });

  it("refuses the header on a route that shows a secret once", async () => {
    const res = await call("/secret", {}, { key: "k-secret" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code: "bad_request" } });
    expect(JSON.stringify(body)).toContain("secret once");
    expect(runs.secret).toBe(0);
    expect(await rowsFor("k-secret")).toHaveLength(0);
    expect((await call("/secret", {})).status).toBe(201);
  });

  it("refuses a key that is empty, too long or not visible ASCII", async () => {
    for (const key of ["", "x".repeat(256), "has space"]) {
      const res = await call("/things", {}, { key });
      expect(res.status).toBe(400);
    }
    expect(runs.create).toBe(0);
  });

  it("deletes expired keys, and an expired key no longer replays", async () => {
    await call("/things", { name: "a" }, { key: "k-old" });
    await call("/things", { name: "a" }, { key: "k-new" });
    await db.idempotencyKey.updateMany({
      where: { key: "k-old", organizationId: ORG_A },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    // Before the clean-up runs, the expired row is ignored and replaced.
    const fresh = await call("/things", { name: "b" }, { key: "k-old" });
    expect(fresh.status).toBe(201);
    expect(fresh.headers.get("Idempotent-Replayed")).toBeNull();

    await db.idempotencyKey.updateMany({
      where: { key: "k-old", organizationId: ORG_A },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const deleted = await idem.deleteExpiredIdempotencyKeys();
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(await rowsFor("k-old")).toHaveLength(0);
    expect(await rowsFor("k-new")).toHaveLength(1);
  });
});
