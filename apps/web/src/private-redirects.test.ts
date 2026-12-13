import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadPrivateRedirects } from "../private-redirects.js";

// The optional loader: a build with the private folder's `redirects.js`
// gets its rules, a build without it gets none.

const made: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "private-redirects-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

describe("loadPrivateRedirects", () => {
  it("returns the rules of a redirects.js that is there", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, "redirects.js"),
      'export const PRIVATE_REDIRECTS = [{ source: "/a", destination: "/b", permanent: false }];\n',
    );
    expect(await loadPrivateRedirects(dir)).toEqual([
      { source: "/a", destination: "/b", permanent: false },
    ]);
  });

  it("returns none when the folder has no redirects.js", async () => {
    expect(await loadPrivateRedirects(tempDir())).toEqual([]);
  });

  it("returns none when the folder itself is missing", async () => {
    const dir = path.join(tempDir(), "absent");
    expect(await loadPrivateRedirects(dir)).toEqual([]);
  });
});
