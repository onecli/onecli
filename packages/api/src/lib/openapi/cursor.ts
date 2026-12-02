import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { z } from "@hono/zod-openapi";
import { OAUTH_STATE_SECRET, SECRET_ENCRYPTION_KEY } from "../env";
import { ServiceError } from "../../services/errors";

/**
 * Cursor paging for every `/v2` list.
 *
 * Order is fixed: `createdAt` then `id`, both descending by default (a
 * list may ask for both ascending), so the order is total. The next page is
 * "rows strictly after this (createdAt, id)", not an offset, so a row added
 * while paging is neither skipped nor shown twice.
 *
 * The cursor is base64url JSON of the last row's position, the list's name,
 * the organization and the filters, signed with HMAC-SHA256. Any mismatch on
 * read is a 400 `bad_request`. The query must still filter by the caller's
 * organization: the cursor only says where to start.
 */

export const PAGE_LIMIT_DEFAULT = 50;
export const PAGE_LIMIT_MAX = 100;

/** The HKDF label: this key is for cursors only, never shared with another use. */
const CURSOR_KEY_LABEL = "onecli/v2/cursor";

let cachedKey: Buffer | undefined;

/**
 * A key of its own, derived with HKDF-SHA256 from the server secret the API
 * already holds for signing (the OAuth state secret, else the secret
 * encryption key, the same order the OAuth state signer reads them in). No
 * new setting. Fails closed when neither is set.
 */
const cursorKey = (): Buffer => {
  if (cachedKey) return cachedKey;
  const secret = OAUTH_STATE_SECRET || SECRET_ENCRYPTION_KEY;
  if (!secret) {
    throw new Error(
      "Cursor signing needs OAUTH_STATE_SECRET or SECRET_ENCRYPTION_KEY.",
    );
  }
  cachedKey = Buffer.from(
    hkdfSync("sha256", secret, Buffer.alloc(0), CURSOR_KEY_LABEL, 32),
  );
  return cachedKey;
};

/** `?limit=` and `?cursor=`, the query every list takes. */
export const pageQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PAGE_LIMIT_MAX)
    .default(PAGE_LIMIT_DEFAULT)
    .openapi({ description: "How many rows, 1 to 100. Default 50." }),
  cursor: z.string().min(1).max(2048).optional().openapi({
    description: "The nextCursor of the previous page. Opaque.",
  }),
});

export type PageQuery = z.infer<typeof pageQuerySchema>;

/** `{ data, nextCursor }`, the answer of every list. */
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({
    data: z.array(item),
    nextCursor: z.string().nullable().openapi({
      description: "Pass as ?cursor= for the next page. null on the last.",
    }),
  });

/** Which list, for whom, with what filters. Bound into every cursor. */
export interface PageScope {
  list: string;
  organizationId: string;
  filters?: Record<string, string | undefined>;
}

/** Where a page starts: strictly after this row. */
export interface PagePosition {
  createdAt: Date;
  id: string;
}

const payloadSchema = z.object({
  v: z.literal(1),
  l: z.string(),
  o: z.string(),
  f: z.record(z.string(), z.string()),
  c: z.string().datetime(),
  i: z.string(),
});

type Payload = z.infer<typeof payloadSchema>;

/** Filters in one fixed form: unset ones dropped, keys sorted. */
const canonicalFilters = (
  filters: PageScope["filters"],
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const key of Object.keys(filters ?? {}).sort()) {
    const value = filters?.[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
};

const sign = (body: string): Buffer =>
  createHmac("sha256", cursorKey()).update(body).digest();

export const encodeCursor = (
  scope: PageScope,
  position: PagePosition,
): string => {
  const payload: Payload = {
    v: 1,
    l: scope.list,
    o: scope.organizationId,
    f: canonicalFilters(scope.filters),
    c: position.createdAt.toISOString(),
    i: position.id,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body).toString("base64url")}`;
};

const badCursor = () =>
  new ServiceError("BAD_REQUEST", "The cursor is not valid for this list.");

/**
 * Reads a cursor back. Throws a `BAD_REQUEST` ServiceError (400
 * `bad_request` on `/v2`) when the signature, the list, the organization or
 * the filters do not match.
 */
export const decodeCursor = (raw: string, scope: PageScope): PagePosition => {
  const [body, sig, extra] = raw.split(".");
  if (!body || !sig || extra !== undefined) throw badCursor();
  const expected = sign(body);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw badCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw badCursor();
  }
  const result = payloadSchema.safeParse(parsed);
  if (!result.success) throw badCursor();
  const payload = result.data;
  if (payload.l !== scope.list || payload.o !== scope.organizationId) {
    throw badCursor();
  }
  if (
    JSON.stringify(payload.f) !==
    JSON.stringify(canonicalFilters(scope.filters))
  ) {
    throw badCursor();
  }
  return { createdAt: new Date(payload.c), id: payload.i };
};

/** Which way a list walks: `desc` (newest first, the default) or `asc`. */
export type PageDirection = "asc" | "desc";

/** Rows strictly after a position, newest first. Prisma `where` shape. */
export interface AfterPositionWhereDesc {
  OR: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }];
}

/** Rows strictly after a position, oldest first. Prisma `where` shape. */
export interface AfterPositionWhereAsc {
  OR: [{ createdAt: { gt: Date } }, { createdAt: Date; id: { gt: string } }];
}

/** Rows strictly after a position, in the order of `D`. */
export type AfterPositionWhere<D extends PageDirection = "desc"> =
  D extends "asc" ? AfterPositionWhereAsc : AfterPositionWhereDesc;

/** The fixed order of `D`: `createdAt`, then `id`, the same way. */
export type PageOrderBy<D extends PageDirection = "desc"> = D extends "asc"
  ? [{ createdAt: "asc" }, { id: "asc" }]
  : [{ createdAt: "desc" }, { id: "desc" }];

/** Rows strictly after `position` in the order of `direction`. Function
 *  overloads, not a const arrow: the answer's type follows `direction`. */
export function afterPosition(position: PagePosition): AfterPositionWhere;
export function afterPosition<D extends PageDirection>(
  position: PagePosition,
  direction: D,
): AfterPositionWhere<D>;
export function afterPosition(
  position: PagePosition,
  direction: PageDirection = "desc",
): AfterPositionWhereAsc | AfterPositionWhereDesc {
  if (direction === "asc") {
    return {
      OR: [
        { createdAt: { gt: position.createdAt } },
        { createdAt: position.createdAt, id: { gt: position.id } },
      ],
    };
  }
  return {
    OR: [
      { createdAt: { lt: position.createdAt } },
      { createdAt: position.createdAt, id: { lt: position.id } },
    ],
  };
}

/** The paging parts of a Prisma `findMany` in the order of `D`. */
export interface PageArgs<D extends PageDirection = "desc"> {
  where: AfterPositionWhere<D> | Record<string, never>;
  orderBy: PageOrderBy<D>;
  take: number;
}

/**
 * The paging parts of a Prisma `findMany`: the start, the fixed order, and
 * `take`. The caller adds its own `organizationId` filter beside `where`.
 *
 * `direction` defaults to `desc` (newest first). A list that walks `asc`
 * must also bind its order into the scope's filters (`order: "asc"`), so a
 * cursor made for the other direction is refused (400) and never walks the
 * wrong way.
 */
export function pageArgs(query: PageQuery, scope: PageScope): PageArgs;
export function pageArgs<D extends PageDirection>(
  query: PageQuery,
  scope: PageScope,
  direction: D,
): PageArgs<D>;
export function pageArgs(
  query: PageQuery,
  scope: PageScope,
  direction: PageDirection = "desc",
): PageArgs<"asc"> | PageArgs<"desc"> {
  const position = query.cursor ? decodeCursor(query.cursor, scope) : null;
  if (direction === "asc") {
    return {
      where: position ? afterPosition(position, "asc") : {},
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: query.limit + 1,
    };
  }
  return {
    where: position ? afterPosition(position) : {},
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // One more than the page, to know whether a next page exists.
    take: query.limit + 1,
  };
}

/** Turns the `take: limit + 1` rows into `{ data, nextCursor }`. */
export const toPage = <T extends PagePosition>(
  rows: T[],
  query: PageQuery,
  scope: PageScope,
): { data: T[]; nextCursor: string | null } => {
  const data = rows.slice(0, query.limit);
  const last = data[data.length - 1];
  const nextCursor =
    rows.length > query.limit && last ? encodeCursor(scope, last) : null;
  return { data, nextCursor };
};
