import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Org-level credentials are FREE, and must stay that way.
 *
 * One org-level connection, secret, or LLM key serves every workspace in the
 * organization — sharing credentials across workspaces is how a self-hosted
 * team runs the product, not a private feature. The whole surface
 * (connections, secrets, custom OAuth config, blocklist, and the org OAuth
 * handlers behind it) stays shared, outside every private folder, and nothing
 * on the path may depend on what the build installs.
 *
 * This is the leaving artifact for the move (the team precedent).
 * Without it, a future refactor could quietly slide org credentials into a
 * private folder and nothing would object.
 */

// Resolved relative to this file, never via `git rev-parse`: inside a git
// hook (pre-push runs this suite), GIT_DIR points at the invoking checkout's
// git dir and rev-parse answers for the wrong tree.
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

// A folder named `private` or `(private)` anywhere on the path: the private
// code, which the open-source build does not have.
const PRIVATE_FOLDER = /(^|\/)(private|\(private\))\//;

// An import of private code, in any spelling shared code could use: the
// private package, the `@private/<entry>` alias, or a relative path into a
// private folder.
const PRIVATE_IMPORT =
  /["'](@onecli\/api-private|@private\/|[^"']*\/private\/)/;

const FREE_ORG_CREDENTIAL_FILES = [
  // API surface
  "packages/api/src/routes/org-connections.ts",
  "packages/api/src/routes/org-apps.ts",
  "packages/api/src/routes/org-secrets.ts",
  // Connection-native repository grants are free, unlike per-agent policies.
  "packages/api/src/routes/github-app-share.ts",
  "packages/api/src/services/github-app-share-service.ts",
  "apps/web/src/hooks/use-github-app-share.ts",
  // Org OAuth + credential-resolution cores (also the shared interceptor
  // implementations boot-injected into the oauthOrg/orgAppConfig slots)
  "packages/api/src/apps/oauth-org.ts",
  "packages/api/src/apps/resolve-org-credentials.ts",
  "packages/api/src/apps/org-app-config.ts",
  // Web surface: the org's Apps settings, where shared apps live since the
  // old Settings modal page went (ruling 399). It must not lock anything.
  "apps/web/src/app/(dashboard)/o/[orgId]/settings/(tabs)/apps/_components/org-apps-page-body.tsx",
];

describe("org credentials are free", () => {
  it("lives outside every private folder", () => {
    for (const file of FREE_ORG_CREDENTIAL_FILES) {
      expect(file).not.toMatch(PRIVATE_FOLDER);
    }
  });

  it("never depends on what the build installs", () => {
    // A single build check anywhere on this path would make sharing a
    // credential across workspaces a paid action on a self-hosted deployment.
    for (const file of FREE_ORG_CREDENTIAL_FILES) {
      const source = readFileSync(`${repoRoot}/${file}`, "utf8");
      expect(source).not.toMatch(
        /buildFeaturesOn|Not available on this deployment/,
      );
    }
  });

  it("reaches the paid parts only through the hook seams", () => {
    // The plan limit on secret creation is real, and it must arrive by
    // injection: a direct import of the limit service would drag private
    // code into free code and break the boundary the other way.
    const secrets = readFileSync(
      `${repoRoot}/packages/api/src/routes/org-secrets.ts`,
      "utf8",
    );
    expect(secrets).toContain("getResourceHooks()");
    expect(secrets).not.toMatch(PRIVATE_IMPORT);

    // The connect/OAuth cores must not statically reach private code.
    for (const file of [
      "packages/api/src/routes/org-apps.ts",
      "packages/api/src/routes/org-connections.ts",
      "packages/api/src/apps/oauth-org.ts",
    ]) {
      const source = readFileSync(`${repoRoot}/${file}`, "utf8");
      expect(source).not.toMatch(PRIVATE_IMPORT);
    }
  });

  it("spots a private import in each spelling", () => {
    // Positive control: the pattern above must see every way shared code
    // could name private code, or the two checks would pass on nothing.
    // Bare quoted specifiers, so the repo's own import scan does not read
    // these samples as imports.
    for (const specifier of [
      '"@onecli/api-private"',
      '"@onecli/api-private/server"',
      '"@private/server"',
      '"../private/services/limits"',
    ]) {
      expect(specifier).toMatch(PRIVATE_IMPORT);
    }
    expect('"../services/secret-service"').not.toMatch(PRIVATE_IMPORT);
  });
});
