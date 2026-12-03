import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * A vault is made in one place: `createVaultInTx` in
 * `access-profile-service.ts`. It writes the vault with its access profile
 * and then tells the build a vault was made, in the caller's transaction. A create
 * anywhere else would make a
 * vault the build never hears about, so it would miss the default
 * permissions of every item open to all vaults.
 *
 * This reads the source as text and counts every way a workspace row can
 * be written. It does not strip comments: a comment that spells out a
 * create call is counted too, so write such comments in words.
 *
 * Not scanned: test files, files under a `testing` folder, and files that
 * import vitest (the shared suites). They seed rows directly on purpose.
 * `apps/gateway-e2e` is a test app and is not scanned either.
 */

const REPO = join(import.meta.dirname, "../../../..");

/** Every folder with code that can reach the database. */
const ROOTS = [
  "packages/api/src",
  "packages/db/src",
  "apps/api-server/src",
  "apps/web/src",
];

const THE_ONE = "packages/api/src/services/access-profile-service.ts";

/**
 * The one other file that may create a workspace row, and how many times.
 *
 * The data move (`createVault` in `services/vault-move/apply.ts`, on the
 * data move's branch) makes the extra vaults of a workspace it splits. It
 * writes the vault with its access profile but does not tell the build.
 * The reason: it runs before the organization is on the new model, and can
 * run again for an organization it skipped. It writes no item that is open
 * to all vaults. The sharing rows of the split workspace are copied onto
 * the new vault by the move's own hook.
 *
 * One case this leaves open: an organization moved by a later run, when
 * one of its items is by then open to all vaults. A vault that run makes
 * by a split would miss its default permissions. Its agents would get
 * less than they should, never more. The data move's commit that lifts
 * its refusals calls `createVaultInTx` instead, and this entry goes with
 * that commit.
 */
const EXCEPTIONS: Record<string, number> = {
  "packages/api/src/services/vault-move/apply.ts": 1,
};

/** Each way to write a vault row: client calls, nested writes, SQL (the
 * table's name today, and the one it had before the rename). */
const CREATE_FORMS = [
  /\bworkspace\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(/g,
  /\bworkspaces?\s*:\s*\{\s*(?:create|createMany|connectOrCreate|upsert)\b/g,
  /\binsert\s+into\s+"?(?:vaults|workspaces)"?/gi,
];

const countVaultCreates = (text: string): number =>
  CREATE_FORMS.reduce(
    (total, form) => total + (text.match(form)?.length ?? 0),
    0,
  );

const isTestSupport = (path: string, text: string): boolean =>
  /\.(?:test|spec)\.tsx?$/.test(path) ||
  path.split(sep).includes("testing") ||
  /from\s+["']vitest["']/.test(text);

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name.startsWith(".")
        ? []
        : sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });

const scan = () => {
  const counts = new Map<string, number>();
  let files = 0;
  for (const root of ROOTS) {
    const dir = join(REPO, root);
    // The open-source build has no private folders, and a root may be absent.
    if (!existsSync(dir)) continue;
    for (const path of sourceFiles(dir)) {
      const text = readFileSync(path, "utf8");
      if (isTestSupport(path, text)) continue;
      files += 1;
      const found = countVaultCreates(text);
      if (found > 0) {
        counts.set(relative(REPO, path).split(sep).join("/"), found);
      }
    }
  }
  return { counts, files };
};

describe("a vault is made in one place", () => {
  it("counts each way to write a workspace row", () => {
    expect(countVaultCreates("await db.workspace.create({ data })")).toBe(1);
    expect(countVaultCreates("tx.workspace\n  .create({})")).toBe(1);
    expect(countVaultCreates("client.workspace.createMany({})")).toBe(1);
    expect(countVaultCreates("db.workspace.upsert({})")).toBe(1);
    expect(countVaultCreates("workspaces: {\n  create: data,\n}")).toBe(1);
    expect(countVaultCreates("workspace: { connectOrCreate: {} }")).toBe(1);
    expect(countVaultCreates('INSERT INTO "vaults" (id)')).toBe(1);
    expect(countVaultCreates("insert into vaults (id)")).toBe(1);
    expect(countVaultCreates('INSERT INTO "workspaces" (id)')).toBe(1);
    // Reads, updates, deletes and other tables are not creates.
    expect(
      countVaultCreates(
        [
          "db.workspace.findMany({})",
          "db.workspace.update({})",
          "db.workspace.delete({})",
          "db.workspaceSeed.create({})",
          "workspaces: { select: { id: true } }",
          "createWorkspace(userId)",
        ].join("\n"),
      ),
    ).toBe(0);
  });

  it("no file but the one function creates a workspace row", () => {
    const { counts, files } = scan();
    // The scan found the code: an empty walk must not pass.
    expect(files).toBeGreaterThan(200);
    expect(counts.get(THE_ONE)).toBe(1);

    const others = [...counts]
      .filter(([path]) => path !== THE_ONE)
      .filter(([path, found]) => found > (EXCEPTIONS[path] ?? 0))
      .map(([path, found]) => `${path}: ${found}`);
    expect(
      others,
      "a vault is made only by createVaultInTx (access-profile-service.ts)",
    ).toEqual([]);
  });

  it("the one function writes the vault and tells the build", () => {
    const text = readFileSync(join(REPO, THE_ONE), "utf8");
    const start = text.indexOf("export const createVaultInTx = ");
    expect(start).toBeGreaterThan(-1);
    const end = text.indexOf("\n};\n", start);
    expect(end).toBeGreaterThan(start);
    const body = text.slice(start, end);
    const create = body.indexOf("tx.workspace.create(");
    const told = body.indexOf("await vaultWasMade(tx, organizationId, ");
    expect(create).toBeGreaterThan(-1);
    // The same client makes the vault and is handed to the build.
    expect(told).toBeGreaterThan(create);
    expect(body).toContain("accessProfile: vaultAccessProfileCreate(");
    // Nobody else can tell the build: the call is not exported.
    expect(text).toContain("\nconst vaultWasMade = (");
    expect(text).not.toContain("export const vaultWasMade");
  });

  it("the build is told from that file and nowhere else", () => {
    const callers: string[] = [];
    for (const root of ROOTS) {
      const dir = join(REPO, root);
      if (!existsSync(dir)) continue;
      for (const path of sourceFiles(dir)) {
        const text = readFileSync(path, "utf8");
        if (isTestSupport(path, text)) continue;
        if (/\.\s*vaultMade\s*\(/.test(text)) {
          callers.push(relative(REPO, path).split(sep).join("/"));
        }
      }
    }
    expect(callers).toEqual([THE_ONE]);
  });
});
