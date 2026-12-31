import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "@hono/zod-openapi";
import { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { errorBodySchema } from "./errors";
import { createV2Router, v2Route, v2NotFound } from "./route";
import {
  decodeCursor,
  encodeCursor,
  pageArgs,
  pageQuerySchema,
  pageSchema,
  toPage,
} from "./cursor";
import type { PageArgs, PagePosition, PageScope } from "./cursor";

vi.hoisted(() => {
  process.env.OAUTH_STATE_SECRET = "cursor-test-secret";
});

vi.mock("@onecli/db", () => ({ Prisma: {}, db: {} }));

// A test-only list. Step 4 ships no real resource, so the rows live here and
// the "query" applies the exact Prisma-shaped args `pageArgs` returns.

interface Row extends PagePosition {
  organizationId: string;
  status: string;
}

let rows: Row[] = [];

const at = (iso: string) => new Date(iso);

type Where = PageArgs["where"];

const matches = (row: Row, where: Where): boolean => {
  if (!("OR" in where)) return true;
  const [older, sameTime] = where.OR;
  const t = row.createdAt.getTime();
  return (
    t < older.createdAt.lt.getTime() ||
    (t === sameTime.createdAt.getTime() && row.id < sameTime.id.lt)
  );
};

/** Stands in for `db.thing.findMany({ where, orderBy, take })`. */
const findMany = (
  organizationId: string,
  status: string | undefined,
  args: PageArgs,
): Row[] =>
  rows
    .filter((r) => r.organizationId === organizationId)
    .filter((r) => status === undefined || r.status === status)
    .filter((r) => matches(r, args.where))
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    )
    .slice(0, args.take);

const ORG_A = "org-a";
const ORG_B = "org-b";

const thingSchema = z.object({ id: z.string(), createdAt: z.string() });

const buildApp = () => {
  const v2 = createV2Router();
  const route = v2Route({
    method: "get",
    path: "/things",
    auth: "none",
    request: {
      query: pageQuerySchema.extend({ status: z.string().optional() }),
      headers: z.object({ "x-test-org": z.string() }),
    },
    responses: {
      200: {
        description: "A page of things.",
        content: { "application/json": { schema: pageSchema(thingSchema) } },
      },
    },
  });
  v2.openapi(route, (c) => {
    const { status, ...page } = c.req.valid("query");
    // In a real route this comes from the auth context.
    const organizationId = c.req.valid("header")["x-test-org"];
    const scope: PageScope = {
      list: "things",
      organizationId,
      filters: { status },
    };
    const found = findMany(organizationId, status, pageArgs(page, scope));
    const result = toPage(found, page, scope);
    return c.json(
      {
        data: result.data.map((r) => ({
          id: r.id,
          createdAt: r.createdAt.toISOString(),
        })),
        nextCursor: result.nextCursor,
      },
      200,
    );
  });
  const outer = new Hono<ApiEnv>();
  outer.route("/v2", v2);
  outer.all("/v2/*", v2NotFound);
  return outer;
};

const page = async (
  app: Hono<ApiEnv>,
  org: string,
  query: Record<string, string>,
) => {
  const res = await app.request(
    `/v2/things?${new URLSearchParams(query).toString()}`,
    { headers: { "x-test-org": org } },
  );
  return res;
};

const okPage = async (
  app: Hono<ApiEnv>,
  org: string,
  query: Record<string, string>,
) => {
  const res = await page(app, org, query);
  expect(res.status).toBe(200);
  return pageSchema(thingSchema).parse(await res.json());
};

const expectBadCursor = async (res: Response) => {
  expect(res.status).toBe(400);
  expect(errorBodySchema.parse(await res.json()).error.code).toBe(
    "bad_request",
  );
};

const all = async (
  app: Hono<ApiEnv>,
  org: string,
  limit: number,
  between?: (pageIndex: number) => void,
) => {
  const ids: string[] = [];
  let cursor: string | null = null;
  let index = 0;
  do {
    const query: Record<string, string> = { limit: String(limit) };
    if (cursor) query.cursor = cursor;
    const body = await okPage(app, org, query);
    ids.push(...body.data.map((d) => d.id));
    cursor = body.nextCursor;
    between?.(index++);
  } while (cursor);
  return ids;
};

const SCOPE: PageScope = { list: "things", organizationId: ORG_A };
const POSITION: PagePosition = {
  createdAt: at("2026-01-01T00:00:00Z"),
  id: "x",
};

beforeEach(() => {
  rows = [];
  // Seven rows in org A, three sharing one createdAt, one in org B.
  for (const [id, iso] of [
    ["a1", "2026-01-01T00:00:01Z"],
    ["a2", "2026-01-01T00:00:02Z"],
    ["a3", "2026-01-01T00:00:03Z"],
    ["a4", "2026-01-01T00:00:03Z"],
    ["a5", "2026-01-01T00:00:03Z"],
    ["a6", "2026-01-01T00:00:04Z"],
    ["a7", "2026-01-01T00:00:05Z"],
  ] as const) {
    rows.push({
      id,
      createdAt: at(iso),
      organizationId: ORG_A,
      status: id === "a2" ? "off" : "on",
    });
  }
  rows.push({
    id: "b1",
    createdAt: at("2026-01-01T00:00:09Z"),
    organizationId: ORG_B,
    status: "on",
  });
});

describe("limit", () => {
  it("defaults to 50 and allows 1 to 100", async () => {
    expect(pageQuerySchema.parse({}).limit).toBe(50);
    expect(pageQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    expect(pageQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(pageQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
  });

  it("answers validation_failed for a limit out of range", async () => {
    const res = await page(buildApp(), ORG_A, { limit: "101" });
    expect(res.status).toBe(422);
    const body = errorBodySchema.parse(await res.json());
    expect(body.error.details[0]?.field).toBe("limit");
  });
});

describe("paging", () => {
  it("walks every row once, in a total order under equal createdAt", async () => {
    const ids = await all(buildApp(), ORG_A, 2);
    expect(ids).toEqual(["a7", "a6", "a5", "a4", "a3", "a2", "a1"]);
  });

  it("gives nextCursor null on the last page", async () => {
    const body = await okPage(buildApp(), ORG_A, { limit: "50" });
    expect(body.data).toHaveLength(7);
    expect(body.nextCursor).toBeNull();
  });

  it("neither skips nor repeats a row when one is added mid-paging", async () => {
    const ids = await all(buildApp(), ORG_A, 3, (i) => {
      if (i === 0) {
        rows.push({
          id: "a8",
          createdAt: at("2026-01-01T00:00:10Z"),
          organizationId: ORG_A,
          status: "on",
        });
        // A row behind the cursor (an older createdAt, say a clock skew)
        // is still ahead of the walk, so it is seen exactly once.
        rows.push({
          id: "a0",
          createdAt: at("2026-01-01T00:00:00Z"),
          organizationId: ORG_A,
          status: "on",
        });
      }
    });
    // The new row sorts before the cursor, so this walk does not see it,
    // and every row that existed is seen exactly once.
    expect(ids).toEqual(["a7", "a6", "a5", "a4", "a3", "a2", "a1", "a0"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("filters by the caller's organization", async () => {
    const ids = await all(buildApp(), ORG_B, 2);
    expect(ids).toEqual(["b1"]);
  });
});

describe("cursor fencing", () => {
  it("reads back what it wrote", () => {
    const cursor = encodeCursor(SCOPE, POSITION);
    expect(decodeCursor(cursor, SCOPE)).toEqual(POSITION);
  });

  it("takes no scope key outside the scope's own: what narrows a list goes in filters", () => {
    // A key beside `filters` would not be signed: a cursor made for one
    // vault would page another. It does not compile.
    const loose = { ...SCOPE, vaultId: "vault-1" };
    // @ts-expect-error vaultId is not a scope key.
    const cursor = encodeCursor(loose, POSITION);
    // @ts-expect-error vaultId is not a scope key.
    expect(decodeCursor(cursor, loose)).toEqual(POSITION);
    // @ts-expect-error vaultId is not a scope key.
    pageArgs({ limit: 1 }, loose);
    // @ts-expect-error vaultId is not a scope key.
    toPage([POSITION], { limit: 1 }, loose);
    const bound = { ...SCOPE, filters: { vault: "vault-1" } };
    expect(decodeCursor(encodeCursor(bound, POSITION), bound)).toEqual(
      POSITION,
    );
    expect(() =>
      decodeCursor(encodeCursor(bound, POSITION), {
        ...SCOPE,
        filters: { vault: "vault-2" },
      }),
    ).toThrow();
  });

  it("refuses a forged cursor", async () => {
    const forged = Buffer.from(
      JSON.stringify({
        v: 1,
        l: "things",
        o: ORG_A,
        f: {},
        c: "2026-01-01T00:00:03Z",
        i: "a4",
      }),
    ).toString("base64url");
    const app = buildApp();
    await expectBadCursor(await page(app, ORG_A, { cursor: forged }));
    await expectBadCursor(
      await page(app, ORG_A, { cursor: `${forged}.${"A".repeat(43)}` }),
    );
    await expectBadCursor(await page(app, ORG_A, { cursor: "not-a-cursor" }));
  });

  it("refuses a cursor with a tampered field", async () => {
    const cursor = encodeCursor(SCOPE, POSITION);
    const [body, sig] = cursor.split(".");
    const payload: unknown = JSON.parse(
      Buffer.from(body ?? "", "base64url").toString("utf8"),
    );
    const tampered = z.object({ i: z.string() }).passthrough().parse(payload);
    const changed = Buffer.from(
      JSON.stringify({ ...tampered, i: "zzz" }),
    ).toString("base64url");
    await expectBadCursor(
      await page(buildApp(), ORG_A, { cursor: `${changed}.${sig}` }),
    );
  });

  it("refuses a cursor from another organization", async () => {
    const app = buildApp();
    const first = await okPage(app, ORG_A, { limit: "2" });
    expect(first.nextCursor).not.toBeNull();
    await expectBadCursor(
      await page(app, ORG_B, { cursor: first.nextCursor ?? "" }),
    );
  });

  it("refuses a cursor signed with the raw secret, not the derived key", () => {
    const cursor = encodeCursor(SCOPE, POSITION);
    const [body] = cursor.split(".");
    const rawSig = createHmac("sha256", "cursor-test-secret")
      .update(body ?? "")
      .digest("base64url");
    expect(() => decodeCursor(`${body}.${rawSig}`, SCOPE)).toThrow(/not valid/);
  });

  it("refuses a cursor from another list", () => {
    const cursor = encodeCursor(SCOPE, POSITION);
    expect(() => decodeCursor(cursor, { ...SCOPE, list: "others" })).toThrow(
      /not valid/,
    );
  });

  it("refuses a cursor reused with other filters", async () => {
    const app = buildApp();
    const first = await okPage(app, ORG_A, { limit: "2", status: "on" });
    const cursor = first.nextCursor ?? "";
    expect(cursor).not.toBe("");
    await expectBadCursor(await page(app, ORG_A, { cursor }));
    await expectBadCursor(await page(app, ORG_A, { cursor, status: "off" }));
    const next = await okPage(app, ORG_A, { cursor, status: "on", limit: "2" });
    expect(next.data.map((d) => d.id)).toEqual(["a5", "a4"]);
  });
});

describe("oldest first (`asc`)", () => {
  // The same rows, walked the other way with the exact args `pageArgs`
  // returns for `asc`.
  const ascScope: PageScope = {
    list: "things",
    organizationId: ORG_A,
    filters: { order: "asc" },
  };
  const ascFind = (args: PageArgs<"asc">): Row[] =>
    rows
      .filter((r) => r.organizationId === ORG_A)
      .filter((r) => {
        if (!("OR" in args.where)) return true;
        const [newer, sameTime] = args.where.OR;
        const t = r.createdAt.getTime();
        return (
          t > newer.createdAt.gt.getTime() ||
          (t === sameTime.createdAt.getTime() && r.id > sameTime.id.gt)
        );
      })
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .slice(0, args.take);

  it("orders by createdAt then id, both ascending, and compares with gt", () => {
    const first = pageArgs({ limit: 3 }, ascScope, "asc");
    expect(first.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(first.where).toEqual({});
    const cursor = encodeCursor(ascScope, POSITION);
    expect(pageArgs({ limit: 3, cursor }, ascScope, "asc").where).toEqual({
      OR: [
        { createdAt: { gt: POSITION.createdAt } },
        { createdAt: POSITION.createdAt, id: { gt: POSITION.id } },
      ],
    });
    // The default stays newest first.
    expect(pageArgs({ limit: 3 }, SCOPE).orderBy).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });

  it("walks two pages oldest first, each row once", () => {
    const one = toPage(
      ascFind(pageArgs({ limit: 4 }, ascScope, "asc")),
      { limit: 4 },
      ascScope,
    );
    expect(one.data.map((r) => r.id)).toEqual(["a1", "a2", "a3", "a4"]);
    const cursor = one.nextCursor ?? "";
    expect(cursor).not.toBe("");
    const two = toPage(
      ascFind(pageArgs({ limit: 4, cursor }, ascScope, "asc")),
      { limit: 4, cursor },
      ascScope,
    );
    expect(two.data.map((r) => r.id)).toEqual(["a5", "a6", "a7"]);
    expect(two.nextCursor).toBeNull();
  });

  it("refuses a newest-first cursor, so it never walks the wrong way", () => {
    const descCursor = encodeCursor(SCOPE, POSITION);
    expect(() =>
      pageArgs({ limit: 3, cursor: descCursor }, ascScope, "asc"),
    ).toThrow(/not valid/);
  });
});
