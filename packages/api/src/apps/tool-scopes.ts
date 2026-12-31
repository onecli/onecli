// How an app says which permission each of its tools needs. Each app's own
// rules are in its definition (`toolScopes`), and `tool-grants.ts` reads
// them to say which tools a connection can use.

/** The scopes a tool works with: holding any one of them is enough. */
export type AnyOf = readonly string[];

/**
 * A tool whose call needs several permissions at once (Attio: a record is
 * read with the records permission AND the one for its object): one scope
 * of every list.
 */
export interface AllOf {
  all: readonly AnyOf[];
}

/** What a tool needs: any one scope of a list, or one of each of several. */
export type Needs = AnyOf | AllOf;

/** A tool that needs no permission: every grant can use it. */
export const NO_PERMISSION: Needs = { all: [] };

/**
 * The scopes each tool needs, for an app whose permissions do not line up
 * with "reads" and "writes". From the provider's API reference ("requires
 * one of the following scopes" on each method's page). At least one way to
 * use each tool is by scopes the app asks for. Others the provider accepts
 * are listed where a connection can hold them (Zoom's admin scopes), and a
 * broader scope counts by itself (`scopeCovers`: all of Drive).
 *
 * A tool named by none of these is decided by its class (`byClass`).
 */
export interface ToolScopes {
  /** Every tool that reads, unless `tools` names it. */
  read?: Needs;
  /** Every tool that writes, unless `tools` names it. */
  write?: Needs;
  /** A tool that works with other scopes than the rest of its class. */
  tools?: Readonly<Record<string, Needs>>;
}
