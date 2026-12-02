import { db } from "@onecli/db";
import type { CryptoService } from "../../lib/crypto-types";
import { getRewrapHooks } from "../../providers/hooks/rewrap-hooks";
import {
  OldWriteFormatError,
  outcomeWithoutOpening,
  rewriteRow,
  ROW_OUTCOMES,
  type OldFormatKeys,
  type RewriteContext,
  type RowOutcome,
} from "./rewrite";
import {
  cellLabel,
  countCell,
  countShortLived,
  listOrganizationIds,
  readBatch,
  REWRAP_BATCH_SIZE,
  SHARED_CELLS,
  type FormatCounts,
  type RewrapCell,
} from "./rows";

/**
 * The re-encrypt pass over every organization.
 *
 * It walks each cell one organization at a time, in batches by row id, and
 * rewrites every value in an old format into the current one. It runs
 * while the product runs, can be stopped between two batches, and goes on
 * from where it stopped. What it rewrites is decided by each stored
 * value's format alone, so a second run writes nothing.
 *
 * The dry run walks the same batches, opens nothing and writes nothing,
 * not even its position.
 *
 * Counts only in every line: never a value, a key or a row id.
 */

/** Milliseconds between two batches. */
export const REWRAP_PAUSE_MS = 100;

/** Every cell of this build: the shared ones, then the build's own. */
export const rewrapCells = (): RewrapCell[] => [
  ...Object.values(SHARED_CELLS),
  ...getRewrapHooks().cells,
];

/** What a walk met in one cell. `to-rewrite` is the dry run's word. */
export type WalkOutcome = RowOutcome | "to-rewrite";

export interface CellReport {
  /** The cell's frozen table and column. */
  label: string;
  /** Rows the walk met, by what happened to each. */
  outcomes: Partial<Record<WalkOutcome, number>>;
  /** Every value of the cell by format, counted after the walk. */
  after: FormatCounts | null;
}

export interface RewrapSummary {
  apply: boolean;
  organizations: number;
  cells: CellReport[];
  /** The command line tool's sign-in sessions: counted, never rewritten. */
  shortLived: FormatCounts;
  /** Stopped between two batches, before the end. */
  stopped: boolean;
  /**
   * The id of the key new values are sealed under, when the backend names
   * one. A v2 value under another id is not current: it waits to be moved.
   */
  currentKeyId?: string | null;
}

export interface RewrapOptions {
  apply: boolean;
  crypto: CryptoService;
  keys: OldFormatKeys;
  cells: readonly RewrapCell[];
  /** Tables to rewrite beyond the ones that are on by default. */
  include?: ReadonlySet<string>;
  batchSize?: number;
  pauseMs?: number;
  lockBoundMs?: number;
  /** Asked before every batch. True stops the run there. */
  shouldStop?: () => boolean;
  /**
   * Walk these organizations only. The command never sets it and walks
   * them all. Tests set it, since they share one database.
   */
  organizationIds?: readonly string[];
}

const sleep = (ms: number): Promise<void> =>
  ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();

const progressKey = (cell: RewrapCell, organizationId: string) => ({
  organizationId_cellTable_cellColumn: {
    organizationId,
    cellTable: cell.owner.table,
    cellColumn: cell.owner.column,
  },
});

/**
 * Where to start a cell of an organization: after the last row of an
 * unfinished walk, or at the first row. A finished walk starts again at
 * the first row, since a value in an old format can appear after it.
 */
const startAfter = async (
  cell: RewrapCell,
  organizationId: string,
): Promise<string> => {
  const row = await db.cryptoRewrapProgress.findUnique({
    where: progressKey(cell, organizationId),
    select: { lastId: true, doneAt: true },
  });
  return row && !row.doneAt ? row.lastId : "";
};

const saveProgress = async (
  cell: RewrapCell,
  organizationId: string,
  lastId: string,
  done: boolean,
): Promise<void> => {
  const doneAt = done ? new Date() : null;
  await db.cryptoRewrapProgress.upsert({
    where: progressKey(cell, organizationId),
    create: {
      organizationId,
      cellTable: cell.owner.table,
      cellColumn: cell.owner.column,
      lastId,
      doneAt,
    },
    update: { lastId, doneAt },
  });
};

/**
 * One row's rewrite. A database error on the row counts it as failed and
 * the run goes on: the row keeps its old value, which holds the exit code.
 * A backend that seals in an old format still stops the run.
 */
const rewriteOrFail = async (
  context: RewriteContext,
  cell: RewrapCell,
  organizationId: string,
  row: Parameters<typeof rewriteRow>[3],
): Promise<RowOutcome> => {
  try {
    return await rewriteRow(context, cell, organizationId, row);
  } catch (error) {
    if (error instanceof OldWriteFormatError) throw error;
    return "failed";
  }
};

export const runRewrap = async (
  options: RewrapOptions,
): Promise<RewrapSummary> => {
  const batchSize = options.batchSize ?? REWRAP_BATCH_SIZE;
  const pauseMs = options.pauseMs ?? REWRAP_PAUSE_MS;
  const context: RewriteContext = {
    crypto: options.crypto,
    keys: options.keys,
    include: options.include ?? new Set(),
    lockBoundMs: options.lockBoundMs,
  };
  const organizationIds =
    options.organizationIds ?? (await listOrganizationIds());
  const outcomes = new Map<RewrapCell, Partial<Record<WalkOutcome, number>>>(
    options.cells.map((cell) => [cell, {}]),
  );
  let stopped = false;

  walk: for (const organizationId of organizationIds) {
    for (const cell of options.cells) {
      const met = outcomes.get(cell) ?? {};
      let afterId = options.apply ? await startAfter(cell, organizationId) : "";
      for (;;) {
        if (options.shouldStop?.()) {
          stopped = true;
          break walk;
        }
        const rows = await readBatch(
          db,
          cell,
          organizationId,
          afterId,
          batchSize,
        );
        for (const row of rows) {
          const outcome: WalkOutcome = options.apply
            ? await rewriteOrFail(context, cell, organizationId, row)
            : (outcomeWithoutOpening(cell, row.stored, context) ??
              "to-rewrite");
          met[outcome] = (met[outcome] ?? 0) + 1;
        }
        const last = rows.at(-1);
        const done = !last || rows.length < batchSize;
        // The position is saved only for a walk longer than one batch: a
        // short one costs nothing to walk again.
        if (options.apply && (afterId !== "" || !done)) {
          await saveProgress(cell, organizationId, last?.id ?? afterId, done);
        }
        if (!last || done) break;
        afterId = last.id;
        await sleep(pauseMs);
      }
    }
  }

  const cells: CellReport[] = [];
  for (const cell of options.cells) {
    cells.push({
      label: cellLabel(cell),
      outcomes: outcomes.get(cell) ?? {},
      // A full count, fenced the same way and with no key: what is left.
      after: stopped
        ? null
        : await countCell(db, cell, organizationIds, batchSize),
    });
  }
  return {
    apply: options.apply,
    organizations: organizationIds.length,
    cells,
    shortLived: await countShortLived(db),
    stopped,
    currentKeyId: options.crypto.currentKeyId?.(),
  };
};

/** v2 values of a cell under a key other than the current one. */
export const underOlderKeys = (
  counts: FormatCounts,
  currentKeyId: string | null | undefined,
): number =>
  typeof currentKeyId === "string"
    ? Object.entries(counts.v2)
        .filter(([keyId]) => keyId !== currentKeyId)
        .reduce((n, [, count]) => n + count, 0)
    : 0;

/**
 * Values of a cell that are not in the current format, or are in it under
 * a key other than the current one.
 */
export const notCurrent = (
  counts: FormatCounts,
  currentKeyId?: string | null,
): number =>
  counts.v1Local +
  counts.v1Envelope +
  counts.unknown +
  counts.unowned +
  underOlderKeys(counts, currentKeyId);

/**
 * 0 only when the run reached the end and every value of every cell is in
 * the current format. 1 while any is not, whatever the reason (a failure,
 * a table left off by setting, a row with no organization), or when the
 * run was stopped. The short-lived sign-in sessions never count.
 */
export const exitCodeOf = (summary: RewrapSummary): number =>
  summary.stopped ||
  summary.cells.some(
    (c) => !c.after || notCurrent(c.after, summary.currentKeyId) > 0,
  )
    ? 1
    : 0;

/** Rows a run tried and could not rewrite, over every cell. All kept. */
export const failedCount = (summary: RewrapSummary): number =>
  summary.cells.reduce((n, c) => n + (c.outcomes.failed ?? 0), 0);

/**
 * What a run that did not end clean says on the error stream: how many
 * rows it tried and kept. A count only, like the report.
 */
export const failedLine = (summary: RewrapSummary): string =>
  `failed, kept: ${failedCount(summary)}`;

const OUTCOME_WORDS: Record<WalkOutcome, string> = {
  rewritten: "rewritten",
  "to-rewrite": "to rewrite",
  current: "already current",
  skipped: "skipped, changed meanwhile",
  busy: "busy, being refreshed, left for the next run",
  "no-key-here": "old format this server has no key for",
  failed: "failed, kept",
  unknown: "unknown format, kept",
  "off-by-setting": "skipped by setting",
  "count-only": "counted only, not rewritten by this version",
};

/**
 * The wait an operator needs before removing a key or dropping an old
 * format: the gateway keeps a connection's stored values in its cached
 * connect response for up to 60 seconds (`CACHE_TTL_SECS` in
 * `apps/gateway/crates/proxy/src/connect.rs`).
 */
export const CACHE_WAIT_LINE =
  "Wait at least 60 seconds after a clean run before removing a key: " +
  "the gateway caches stored values for up to that long.";

const formatWords = (
  counts: FormatCounts,
  currentKeyId?: string | null,
): string[] => [
  ...Object.entries(counts.v2)
    .sort()
    .map(([keyId, n]) =>
      typeof currentKeyId === "string" && keyId !== currentKeyId
        ? `current format, older key ${keyId}: ${n}`
        : `current format, key ${keyId}: ${n}`,
    ),
  `old 3-part format: ${counts.v1Local}`,
  `old 4-part format: ${counts.v1Envelope}`,
  `unknown format: ${counts.unknown}`,
];

/** The report. Counts, formats and key ids only. */
export const summaryLines = (summary: RewrapSummary): string[] => {
  const lines = [
    summary.apply
      ? "re-encrypt pass"
      : "re-encrypt pass, dry run, nothing written",
    `organizations: ${summary.organizations}`,
  ];
  const order: WalkOutcome[] = ["to-rewrite", ...ROW_OUTCOMES];
  for (const cell of summary.cells) {
    lines.push(cell.label);
    for (const outcome of order) {
      const n = cell.outcomes[outcome];
      if (n) lines.push(`  ${OUTCOME_WORDS[outcome]}: ${n}`);
    }
    if (cell.after) {
      for (const line of formatWords(cell.after, summary.currentKeyId)) {
        lines.push(`  now, ${line}`);
      }
      lines.push(
        `  now, with an old value and no organization: ${cell.after.unowned}`,
      );
    }
  }
  lines.push("cli_auth_sessions.key_ciphertext (short-lived, never rewritten)");
  for (const line of formatWords(summary.shortLived)) lines.push(`  ${line}`);
  // Before the closing line, which stays the run's status.
  const rewrote = summary.cells.some((c) => (c.outcomes.rewritten ?? 0) > 0);
  if (rewrote || exitCodeOf(summary) !== 0) lines.push(CACHE_WAIT_LINE);
  if (summary.stopped) {
    lines.push("stopped before the end: run again to go on");
  } else {
    const after = summary.cells.flatMap((c) => (c.after ? [c.after] : []));
    const left = after.reduce(
      (n, c) => n + notCurrent(c, summary.currentKeyId),
      0,
    );
    const threePart = after.reduce((n, c) => n + c.v1Local, 0);
    const older = after.reduce(
      (n, c) => n + underOlderKeys(c, summary.currentKeyId),
      0,
    );
    lines.push(`old 3-part format left, over every table: ${threePart}`);
    lines.push(`under an older key, over every table: ${older}`);
    lines.push(`not in the current format: ${left}`);
  }
  return lines;
};
