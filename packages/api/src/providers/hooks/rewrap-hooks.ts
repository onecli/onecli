import type { CiphertextCell } from "../../lib/ciphertext-owners";

/**
 * One encrypted cell the re-encrypt pass walks, as data. Constants in code
 * only: the live names are put into SQL text, and the pass refuses
 * anything but a plain name.
 */
export interface RewrapCell {
  /** The frozen names the value is sealed under. Never a live name. */
  readonly owner: CiphertextCell;
  /** The table and column as the database names them today. */
  readonly liveTable: string;
  readonly liveColumn: string;
  /** Set when the value is one text field inside a JSON column. */
  readonly jsonField?: string;
  /**
   * How a row names its organization:
   * - `scope`: its own organization id, or else its workspace's.
   * - `workspace`: always through its workspace.
   * - `organization`: always its own organization id.
   */
  readonly ownedThrough: "scope" | "workspace" | "organization";
  /**
   * Rewritten only while holding the gateway's refresh lock for the row.
   * The gateway stores a refreshed token only over the exact value it
   * read, so a rewrite in between would make it drop the new token.
   */
  readonly refreshLock?: boolean;
  /** Rewritten only when a run names its table (`--include`). */
  readonly offByDefault?: boolean;
  /** Counted and reported, never rewritten by this version. */
  readonly countOnly?: boolean;
}

/**
 * What a build adds to the re-encrypt pass: the encrypted cells of tables
 * only that build has. The shared pass never names such a table.
 *
 * A plain holder, like the data move's: every edition reads the same
 * default when the build passes nothing, which is no extra cell.
 */
export interface RewrapHooks {
  cells: readonly RewrapCell[];
}

const noRewrapHooks: RewrapHooks = { cells: [] };

let current: RewrapHooks = noRewrapHooks;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initRewrapHooks = (hooks: RewrapHooks | null): void => {
  current = hooks ?? noRewrapHooks;
};

export const getRewrapHooks = (): RewrapHooks => current;
