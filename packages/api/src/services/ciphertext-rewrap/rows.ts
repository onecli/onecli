import { db, Prisma } from "@onecli/db";
import { storedFormat, type StoredFormat } from "../../lib/ciphertext-format";
import {
  CIPHERTEXT_COLUMNS,
  EXTERNAL_SOURCE_CELLS,
} from "../../lib/ciphertext-owners";
import type { RewrapCell } from "../../providers/hooks/rewrap-hooks";

export type { RewrapCell };

/**
 * The cells the re-encrypt pass walks, and its reads.
 *
 * Every row is read with ONE organization in the query. Which organization
 * a row belongs to is the rule its value is sealed by (`ownerOrgId` in
 * `lib/ciphertext-owners.ts`, and the gateway's own lookups), written here
 * in SQL once per kind of table (`ownedBy`). So the organization a batch
 * was read for is the organization its values are sealed for.
 *
 * Nothing here opens a value, needs a key, or writes. A count holds
 * formats and key ids only, never a value and never a row id.
 */

type Reader = Prisma.TransactionClient | typeof db;

/** Rows per batch. */
export const REWRAP_BATCH_SIZE = 200;

/**
 * The cells every build has. A build adds its own through a hook
 * (`providers/hooks/rewrap-hooks.ts`, where a cell's fields are described).
 */
export const SHARED_CELLS = {
  secret: {
    owner: CIPHERTEXT_COLUMNS.secret,
    liveTable: "secrets",
    liveColumn: "encrypted_value",
    ownedThrough: "scope",
  },
  // A key's earlier values. Sealed for their own rows, so a rotation of
  // the key rewrites them as it does the key.
  serviceVersion: {
    owner: CIPHERTEXT_COLUMNS.serviceVersion,
    // The table's own name. The sealed owner name above stays as it was
    // sealed.
    liveTable: "service_versions",
    liveColumn: "encrypted_value",
    ownedThrough: "organization",
  },
  appConnection: {
    owner: CIPHERTEXT_COLUMNS.appConnection,
    liveTable: "app_connections",
    liveColumn: "credentials",
    ownedThrough: "scope",
    refreshLock: true,
    // Off until the API's own writer of this column is settled: it also
    // compares on the stored value, and a rewrite in between makes one
    // reconnect answer "try again".
    offByDefault: true,
  },
  appConfig: {
    owner: CIPHERTEXT_COLUMNS.appConfig,
    liveTable: "app_configs",
    liveColumn: "credentials",
    ownedThrough: "scope",
  },
  onepasswordToken: {
    owner: EXTERNAL_SOURCE_CELLS.onepasswordToken,
    liveTable: "external_sources",
    liveColumn: "connection_data",
    jsonField: "encrypted_service_account_token",
    ownedThrough: "workspace",
    // A write to this row makes the gateway close and reload the live
    // session of that vault (it compares the row's generation). Counted
    // only until that reload is known to be safe.
    countOnly: true,
  },
  keepersecurityConfig: {
    owner: EXTERNAL_SOURCE_CELLS.keepersecurityConfig,
    liveTable: "external_sources",
    liveColumn: "connection_data",
    jsonField: "encrypted_ksm_config",
    ownedThrough: "workspace",
    // As with 1Password: a rewrite makes the gateway reload the session.
    countOnly: true,
  },
  bitwardenPairing: {
    owner: EXTERNAL_SOURCE_CELLS.bitwardenPairing,
    liveTable: "external_sources",
    liveColumn: "connection_data",
    jsonField: "encrypted",
    ownedThrough: "workspace",
    countOnly: true,
  },
} as const satisfies Record<string, RewrapCell>;

/** Whether a run rewrites a cell: on by default, or named by the run. */
export const cellIsOn = (
  cell: RewrapCell,
  include: ReadonlySet<string>,
): boolean => !cell.offByDefault || include.has(cell.liveTable);

/** What a report calls a cell: its frozen table and column. */
export const cellLabel = (cell: RewrapCell): string =>
  `${cell.owner.table}.${cell.owner.column}`;

const PLAIN_NAME = /^[a-z][a-z0-9_]*$/;

const plainName = (name: string): string => {
  if (!PLAIN_NAME.test(name)) {
    throw new Error("a re-encrypt cell names a table or column badly");
  }
  return name;
};

/** The SQL pieces of a cell, for a row aliased `t`. */
export const sqlOf = (cell: RewrapCell) => {
  const column = `"${plainName(cell.liveColumn)}"`;
  const field = cell.jsonField ? plainName(cell.jsonField) : null;
  return {
    table: Prisma.raw(`"${plainName(cell.liveTable)}"`),
    /** The stored value as text, or NULL when the row holds none. */
    value: Prisma.raw(
      field
        ? `(CASE WHEN jsonb_typeof(t.${column} -> '${field}') = 'string' ` +
            `THEN t.${column} ->> '${field}' END)`
        : `t.${column}`,
    ),
    /** `SET` that puts a new value in the cell and touches nothing else. */
    assign: (sealed: string): Prisma.Sql =>
      field
        ? Prisma.sql`${Prisma.raw(column)} = jsonb_set(${Prisma.raw(
            `t.${column}`,
          )}, ${Prisma.raw(`'{${field}}'`)}, to_jsonb(${sealed}::text))`
        : Prisma.sql`${Prisma.raw(column)} = ${sealed}`,
  };
};

const IN_ORG_WORKSPACE = (organizationId: string): Prisma.Sql => Prisma.sql`
  t.vault_id IN (
    SELECT w.id FROM vaults w WHERE w.organization_id = ${organizationId}
  )`;

/**
 * The fence: the row aliased `t` belongs to this organization. Used by
 * every read and every write of the pass.
 */
export const ownedBy = (
  cell: RewrapCell,
  organizationId: string,
): Prisma.Sql => {
  if (cell.ownedThrough === "organization") {
    return Prisma.sql`(t.organization_id = ${organizationId})`;
  }
  if (cell.ownedThrough === "workspace") {
    return Prisma.sql`(${IN_ORG_WORKSPACE(organizationId)})`;
  }
  return Prisma.sql`(
    t.organization_id = ${organizationId}
    OR (t.organization_id IS NULL AND ${IN_ORG_WORKSPACE(organizationId)})
  )`;
};

/** The row aliased `t` belongs to no organization at all. */
const ownedByNone = (cell: RewrapCell): Prisma.Sql => {
  const noWorkspace = Prisma.sql`(
    t.vault_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM vaults w WHERE w.id = t.vault_id)
  )`;
  if (cell.ownedThrough === "organization") {
    return Prisma.sql`(t.organization_id IS NULL)`;
  }
  if (cell.ownedThrough === "workspace") return noWorkspace;
  return Prisma.sql`(t.organization_id IS NULL AND ${noWorkspace})`;
};

/** One stored value and the id of its row. */
export interface StoredRow {
  id: string;
  stored: string;
}

/** Every organization, in id order. */
export const listOrganizationIds = async (
  reader: Reader = db,
): Promise<string[]> =>
  (
    await reader.organization.findMany({
      select: { id: true },
      orderBy: { id: "asc" },
    })
  ).map((o) => o.id);

/**
 * The next rows of one cell that belong to one organization and hold a
 * value, after `afterId`, in id order. Start with `afterId` empty.
 */
export const readBatch = (
  reader: Reader,
  cell: RewrapCell,
  organizationId: string,
  afterId: string,
  limit: number = REWRAP_BATCH_SIZE,
): Promise<StoredRow[]> => {
  const { table, value } = sqlOf(cell);
  return reader.$queryRaw<StoredRow[]>(Prisma.sql`
    SELECT t.id, ${value} AS stored
    FROM ${table} t
    WHERE ${ownedBy(cell, organizationId)}
      AND ${value} IS NOT NULL
      AND t.id > ${afterId}
    ORDER BY t.id
    LIMIT ${limit}`);
};

/**
 * How many rows of a cell hold a value that is not in the current format
 * and belong to no organization. Such a row is left when its workspace or
 * its organization is deleted: the foreign keys set the id to NULL and
 * keep the row. No batch ever reads them, so they are never rewritten.
 * They are counted.
 */
export const countUnowned = async (
  reader: Reader,
  cell: RewrapCell,
): Promise<number> => {
  const { table, value } = sqlOf(cell);
  // A value in the current format is done wherever its row is. The others
  // can never be rewritten: no organization to seal them for.
  const [row] = await reader.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(*)::int AS n
    FROM ${table} t
    WHERE ${value} IS NOT NULL
      AND ${value} NOT LIKE 'v2.%'
      AND ${ownedByNone(cell)}`);
  return row?.n ?? 0;
};

/** How many values of one cell are in each format. */
export interface FormatCounts {
  /** The current format, per key id. */
  v2: Record<string, number>;
  /** The 3-part format from before v2. */
  v1Local: number;
  /** The 4-part format from before v2. */
  v1Envelope: number;
  /** Not a format this build knows. Never rewritten. */
  unknown: number;
  /** Rows with an old value and no organization. Never rewritten. */
  unowned: number;
}

export const emptyCounts = (): FormatCounts => ({
  v2: {},
  v1Local: 0,
  v1Envelope: 0,
  unknown: 0,
  unowned: 0,
});

/** Add one value's format to a count. */
export const tally = (counts: FormatCounts, found: StoredFormat): void => {
  if (found.format === "v2") {
    counts.v2[found.keyId] = (counts.v2[found.keyId] ?? 0) + 1;
  } else if (found.format === "v1-local") {
    counts.v1Local += 1;
  } else if (found.format === "v1-envelope") {
    counts.v1Envelope += 1;
  } else {
    counts.unknown += 1;
  }
};

/**
 * The count of one cell: every value by format, over the given
 * organizations. Reads in the same fenced batches the pass walks, and
 * writes nothing.
 */
export const countCell = async (
  reader: Reader,
  cell: RewrapCell,
  organizationIds: readonly string[],
  batchSize: number = REWRAP_BATCH_SIZE,
): Promise<FormatCounts> => {
  const counts = emptyCounts();
  counts.unowned = await countUnowned(reader, cell);
  for (const organizationId of organizationIds) {
    let afterId = "";
    for (;;) {
      const rows = await readBatch(
        reader,
        cell,
        organizationId,
        afterId,
        batchSize,
      );
      for (const row of rows) tally(counts, storedFormat(row.stored));
      const last = rows.at(-1);
      if (!last || rows.length < batchSize) break;
      afterId = last.id;
    }
  }
  return counts;
};

/**
 * The sign-in sessions of the command line tool hold a sealed key for at
 * most an hour and name no organization of their own. They are counted
 * here, for the report only: never rewritten, never part of the exit code.
 */
export const countShortLived = async (
  reader: Reader = db,
): Promise<FormatCounts> => {
  const counts = emptyCounts();
  const rows = await reader.cliAuthSession.findMany({
    where: { keyCiphertext: { not: null } },
    select: { keyCiphertext: true },
  });
  for (const row of rows) {
    if (row.keyCiphertext) tally(counts, storedFormat(row.keyCiphertext));
  }
  return counts;
};
