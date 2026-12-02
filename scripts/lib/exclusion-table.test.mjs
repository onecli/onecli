import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SYNCED_CARVE_OUT,
  exclusionCarveOuts,
  exclusionGlobs,
  globToRegExp,
  isSyncedUnder,
} from "./exclusion-table.mjs";

const matches = (glob, path) => globToRegExp(glob).test(path);

test("`**/` spans zero or more whole folders", () => {
  for (const path of [
    "private/a.ts",
    "apps/web/private/index.ts",
    "apps/gateway/crates/private/src/lib.rs",
    "a/private/b/private/c",
  ])
    assert.ok(matches("**/private/**", path), `missed: ${path}`);
  for (const path of [
    "apps/web/privatex/a.ts",
    "apps/web/xprivate/a.ts",
    "apps/web/src/lib/private.ts",
    // A file named `private` is not a folder named `private`.
    "apps/web/private",
    "Private/a.ts",
  ])
    assert.ok(!matches("**/private/**", path), `false positive: ${path}`);
});

test("parentheses and brackets are literal, never regex syntax", () => {
  const glob = "**/(private)/**";
  assert.ok(matches(glob, "apps/web/src/app/(private)/review/page.tsx"));
  // As a regex group, `(private)` would also match a plain `private` folder.
  assert.ok(!matches(glob, "apps/web/src/app/private/review/page.tsx"));
  assert.ok(!matches(glob, "apps/web/src/app/(dashboard)/page.tsx"));
  assert.ok(matches("apps/[orgId]/x.ts", "apps/[orgId]/x.ts"));
  assert.ok(!matches("apps/[orgId]/x.ts", "apps/o/x.ts"));
});

test("a trailing `**` spans the rest of the path, under its folder only", () => {
  assert.ok(matches("plans/**", "plans/v3/plan.md"));
  assert.ok(matches("plans/**", "plans/a.md"));
  assert.ok(!matches("plans/**", "plans"));
  assert.ok(!matches("plans/**", "plansx/a.md"));
  assert.ok(!matches("plans/**", "docs/plans/a.md"));
});

test("`*` stays inside one folder, `{a,b}` is either, `.` is literal", () => {
  const glob = "apps/*/cloud-*.{sh,mjs}";
  assert.ok(matches(glob, "apps/web/cloud-entrypoint.sh"));
  assert.ok(matches(glob, "apps/api/cloud-x.mjs"));
  assert.ok(!matches(glob, "apps/web/src/cloud-x.sh"));
  assert.ok(!matches(glob, "apps/web/cloud-x.ts"));
  assert.ok(matches("apps/**/*.cloud", "apps/web/Dockerfile.cloud"));
  assert.ok(matches("apps/**/*.cloud", "apps/a/b/Dockerfile.cloud"));
  assert.ok(!matches("apps/**/*.cloud", "apps/web/Dockerfile.cloudy"));
  assert.ok(!matches("CLAUDE.md", "CLAUDExmd"));
  // Anchored at the repo root: a nested file of the same name is not it.
  assert.ok(!matches("CLAUDE.md", "docs/CLAUDE.md"));
});

// A table in the boundary doc's shape: a header, a separator, path rows, a
// row with a carve-out, a field-level row, and a second table whose first
// cells are not paths.
const DOC = `
| Excluded | Why |
| --- | --- |
| \`deploy/**\` | ours |
| \`.ci/**\` — **except** \`publish.yml\` + \`release.yml\`, which sync | each repo owns its CI |
| \`apps/**/*.cloud\` files (\`apps/{a,b}/x.cloud\`) | deploy artifacts |
| \`A.md\`, \`.meta/**\` | per-repo meta |
| root \`package.json\`: the \`name\` field + scripts (\`gen:x\`, \`dev:y\`) | field-level |

| Name | Value |
| --- | --- |
| \`name\` | prose, not a path |
`;

test("the table's path globs are read from each row's first cell", () => {
  assert.deepEqual(exclusionGlobs(DOC), [
    "deploy/**",
    ".ci/**",
    "apps/**/*.cloud",
    "apps/{a,b}/x.cloud",
    "A.md",
    ".meta/**",
  ]);
});

test("a carve-out is read apart from the globs it is carved from", () => {
  assert.deepEqual(exclusionCarveOuts(DOC), ["publish.yml", "release.yml"]);
  assert.ok(!exclusionGlobs(DOC).includes("publish.yml"));
});

test("the publish/release pair syncs even under an excluded glob", () => {
  const synced = isSyncedUnder([".github/workflows/**"]);
  for (const file of SYNCED_CARVE_OUT) assert.ok(synced(file), file);
  assert.ok(!synced(".github/workflows/ci.yml"));
  assert.ok(synced("apps/web/package.json"));
});
