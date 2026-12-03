/**
 * Which OneCLI edition this process runs as.
 *
 * Two editions exist: `cloud` (the hosted platform) and `onprem` (self-hosted,
 * the default for any unset or unknown value, including the legacy `oss`
 * string). Both serve the same org-scoped surface and URLs. Shared code does
 * not branch on the edition: it asks the build (`lib/build-capabilities.ts`).
 *
 * This module is pure and dependency-free, safe to import from any runtime
 * (client, server, edge). Keep it that way.
 */

/** Distribution edition. */
export type Edition = "onprem" | "cloud";

/** Parsed build edition. */
export interface EditionInfo {
  edition: Edition;
}

/**
 * Normalize the raw `*_EDITION` env value into `{ edition }`.
 *
 * Empty or any unrecognized value (including the legacy `oss`) → `onprem`.
 */
export const parseEdition = (raw: string | undefined | null): EditionInfo => {
  const edition = (raw ?? "").trim().toLowerCase();
  return edition === "cloud" ? { edition: "cloud" } : { edition: "onprem" };
};
