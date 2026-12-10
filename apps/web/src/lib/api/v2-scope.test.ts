import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `GET /v2/me` is asked with an empty `X-Organization-Id`, so a person's
 * own list of organizations never depends on the one in the URL. It is the
 * ONE `/v2` call that may: every other read and write must stay inside an
 * organization, the URL's or one it names.
 *
 * This reads the source, because the mistake it guards is a line of code:
 * a second call copying `me.ts` and dropping its organization.
 */

const SRC = join(import.meta.dirname, "..", "..");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });

/** An organization header set to nothing: `""`, `''` or an empty template. */
const EMPTY_ORGANIZATION = /["']?X-Organization-Id["']?\s*:\s*(?:""|''|``)/gi;

/** Every file that sends the header empty, with how many times. */
const emptyOrganizationSites = (): Record<string, number> => {
  const found: Record<string, number> = {};
  for (const file of sourceFiles(SRC)) {
    const hits = readFileSync(file, "utf8").match(EMPTY_ORGANIZATION);
    if (hits) found[relative(SRC, file)] = hits.length;
  }
  return found;
};

describe("which /v2 calls name no organization", () => {
  it("only GET /v2/me sends an empty organization", () => {
    expect(emptyOrganizationSites()).toEqual({ "lib/api/me.ts": 1 });
  });

  it("no call removes the organization header another way", () => {
    // `connection-test.ts` deletes it to swap in the scope it was given,
    // on a /v1 call. Nothing else may delete or blank it. Not seen here:
    // `connect-credentials.ts` sends an empty one through a ternary on its
    // /v1 call for a vault connect, which `connect-credentials.test.ts`
    // pins. This file is about /v2 calls.
    const removes: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      if (
        /\.delete\(\s*["']X-Organization-Id["']\s*\)/i.test(text) ||
        /["']?X-Organization-Id["']?\s*:\s*(?:undefined|null)\b/i.test(text)
      ) {
        removes.push(relative(SRC, file));
      }
    }
    expect(removes).toEqual(["lib/api/connection-test.ts"]);
  });

  it("the pattern sees each way of writing an empty header", () => {
    for (const line of [
      'headers: { "X-Organization-Id": "" }',
      "headers: { 'X-Organization-Id': '' }",
      'headers: { "x-organization-id": "" }',
      'headers: { "X-Organization-Id" : `` }',
    ]) {
      expect(line.match(EMPTY_ORGANIZATION), line).not.toBeNull();
    }
    for (const line of ['headers: { "X-Organization-Id": orgId }']) {
      expect(line.match(EMPTY_ORGANIZATION), line).toBeNull();
    }
  });
});
