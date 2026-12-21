// ── Git LFS batch operation classification (fail-closed) ────────────────────
//
// A Git LFS batch request (`POST …/info/lfs/objects/batch`) asks either to
// download objects or to upload them, and only its body says which:
// `{"operation": "download" | "upload", "objects": [...]}`. Catalog tools
// tagged with `lfsOps` discriminate on that body, on LFS batch requests only:
// the git clone tool takes a download, the git push tool takes an upload. On
// every other path of those tools (the git pack services, LFS locks) the tag
// does nothing.
//
// This is the TypeScript twin of the gateway's `policy-engine/src/lfs.rs`.
// The two ports MUST stay byte-locked (the shared corpus pins them).
//
// FAIL-CLOSED LAW - every doubtful input classifies as "upload":
// - missing / empty body, or one that is not a JSON object  → upload
// - not EXACTLY ONE literal top-level `"operation"` key
//   (duplicate keys are a parser differential, and so is
//   an escape inside a top-level key)                       → upload
// - an operation other than the string "download"          → upload
// A URL query string, and a body the gateway could only read in part, also
// classify as "upload" (the callers' rule, as for GraphQL).

import { countTopLevelLiteralKeys } from "./graphql";

export type LfsOpKind = "download" | "upload";

/** Where Git LFS lives under a repository's path. */
const LFS = "/info/lfs/";

/** Is this (query-stripped) path a Git LFS batch request? Only there does a
 * tool's `lfsOps` apply. Mirrors `common::git::lfs`: the endpoint is what
 * follows the last `/info/lfs/`, since a repository's path may hold one. */
export const isLfsBatchPath = (path: string): boolean => {
  const base = path.split("?")[0] ?? "";
  const at = base.lastIndexOf(LFS);
  return at !== -1 && base.slice(at + LFS.length) === "objects/batch";
};

/**
 * Classify a Git LFS batch body. Returns "download" only for a body that
 * provably asks to download, "upload" for everything else.
 */
export const classifyLfsBatchBody = (
  body: string | undefined | null,
): LfsOpKind => {
  if (body === undefined || body === null || body.length === 0) return "upload";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "upload";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return "upload";
  if (!("operation" in parsed) || parsed.operation !== "download")
    return "upload";
  return countTopLevelLiteralKeys(body, "operation") === 1
    ? "download"
    : "upload";
};
