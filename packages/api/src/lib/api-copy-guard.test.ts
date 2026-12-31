import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A person reads "vault", never "workspace" or "project": those are the
 * names of the same thing in earlier releases. The table and its model keep
 * the old name (`Workspace`), so the word is one keystroke away in every
 * message. This guard reads every sentence the API can answer with: the
 * string and template literals of `packages/api/src` that hold a space,
 * outside tests. Comments, identifiers, one-word values (`"workspace"`, a
 * scope), SQL and log lines are not sentences a person reads, so the walk
 * is over the AST and skips them.
 *
 * `apps/web/src/lib/ui-copy-guard.test.ts` is the same idea for the
 * dashboard.
 */

const SRC_ROOT = path.resolve(import.meta.dirname, "..");

const OLD_WORD = /\b(workspaces?|projects?)\b/i;

/** Names that hold the word and are not our word for a vault. */
const NAMES = [
  // The request headers, by their real names.
  "X-Workspace-Id",
  "X-Project-Id",
];

/**
 * Files whose sentences may say the word, each with the reason. A file of
 * one app says the word as that app does: a Linear project, a Bitbucket
 * workspace, Google Workspace.
 */
const ANOTHER_PRODUCTS_WORD = "the word of the app it describes";
const ALLOWED_FILES: Record<string, string> = {
  "apps/attio.ts": ANOTHER_PRODUCTS_WORD,
  "apps/bitbucket.ts": ANOTHER_PRODUCTS_WORD,
  "apps/clay.ts": ANOTHER_PRODUCTS_WORD,
  "apps/cloudflare-grant.ts": ANOTHER_PRODUCTS_WORD,
  "apps/flyio.ts": ANOTHER_PRODUCTS_WORD,
  "apps/github-app.ts": ANOTHER_PRODUCTS_WORD,
  "apps/github.ts": ANOTHER_PRODUCTS_WORD,
  "apps/google-admin.ts": ANOTHER_PRODUCTS_WORD,
  "apps/google-keep.ts": ANOTHER_PRODUCTS_WORD,
  "apps/heyreach.ts": ANOTHER_PRODUCTS_WORD,
  "apps/jira.ts": ANOTHER_PRODUCTS_WORD,
  "apps/linear.ts": ANOTHER_PRODUCTS_WORD,
  "apps/monday.ts": ANOTHER_PRODUCTS_WORD,
  "apps/mongodb-atlas.ts": ANOTHER_PRODUCTS_WORD,
  "apps/notion.ts": ANOTHER_PRODUCTS_WORD,
  "apps/onyx-grant.ts": ANOTHER_PRODUCTS_WORD,
  "apps/posthog.ts": ANOTHER_PRODUCTS_WORD,
  "apps/sentry.ts": ANOTHER_PRODUCTS_WORD,
  "apps/supabase.ts": ANOTHER_PRODUCTS_WORD,
  "apps/todoist.ts": ANOTHER_PRODUCTS_WORD,
  "apps/trello.ts": ANOTHER_PRODUCTS_WORD,
  "apps/vercel.ts": ANOTHER_PRODUCTS_WORD,
  "apps/vertex-ai.ts": ANOTHER_PRODUCTS_WORD,
  "apps/webflow.ts": ANOTHER_PRODUCTS_WORD,
  "apps/x.ts": ANOTHER_PRODUCTS_WORD,
  "lib/skills/gateway-skill.ts":
    "the skill names other products: Google Workspace, a Bitbucket workspace",
};

/** Folders of the same kind: every file in them describes other products. */
const ALLOWED_FOLDERS: Record<string, string> = {
  "apps/app-permissions": ANOTHER_PRODUCTS_WORD,
  testing: "test helpers, not answers",
};

const LITERAL_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);

const relative = (file: string) =>
  path.relative(SRC_ROOT, file).split(path.sep).join("/");

const collectSourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return relative(full) in ALLOWED_FOLDERS ? [] : collectSourceFiles(full);
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) return [];
    // Tests, and the shared bodies of tests that run in both editions.
    if (/(\.(test|spec)|-suite)\.ts$/.test(entry.name)) return [];
    return relative(full) in ALLOWED_FILES ? [] : [full];
  });

/** A log line or a SQL text: nobody is answered with either. */
const notAnAnswer = (node: ts.Node): boolean => {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isTaggedTemplateExpression(cur)) return true;
    if (
      ts.isCallExpression(cur) &&
      /^(logger|console)\b/.test(cur.expression.getText())
    ) {
      return true;
    }
  }
  return false;
};

const withoutNames = (text: string) =>
  NAMES.reduce((rest, name) => rest.replaceAll(name, ""), text);

const oldWordsIn = (filePath: string, content: string): string[] => {
  if (!OLD_WORD.test(content)) return [];
  const source = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (LITERAL_KINDS.has(node.kind) && !ts.isImportDeclaration(node.parent)) {
      const { text } = node as ts.LiteralLikeNode;
      // A sentence has a space. A value on its own ("workspace") does not.
      if (
        /\s/.test(text) &&
        OLD_WORD.test(withoutNames(text)) &&
        !notAnAnswer(node)
      ) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        found.push(
          `${relative(filePath)}:${line + 1} ${text.replace(/\s+/g, " ").trim().slice(0, 90)}`,
        );
      }
    }
    node.forEachChild(visit);
  };
  visit(source);
  return found;
};

describe("what the API answers with", () => {
  it("says vault, never workspace or project", () => {
    const found = collectSourceFiles(SRC_ROOT).flatMap((file) =>
      oldWordsIn(file, readFileSync(file, "utf8")),
    );
    expect(
      found,
      `A message says an old word for a vault. Say "vault". When the word is another product's own, add the file to ALLOWED_FILES with the reason:\n${found.join("\n")}`,
    ).toEqual([]);
  });

  it("finds the word in a message, and not in a value, a query or a log line", () => {
    const sample = [
      'throw new ServiceError("NOT_FOUND", "Workspace not found");',
      "const message = `Cannot delete the only project of ${name}`;",
      'const scope = "workspace";',
      "const header = `X-Workspace-Id header is required`;",
      "const rows = db.$queryRaw`SELECT 1 FROM t WHERE scope = 'workspace' AND a = 1`;",
      'logger.warn("no workspace for this key");',
      "// A workspace comment.",
    ].join("\n");
    expect(
      oldWordsIn(path.join(SRC_ROOT, "sample.ts"), sample).map((hit) =>
        hit.replace(/^sample\.ts:/, ""),
      ),
    ).toEqual(["1 Workspace not found", "2 Cannot delete the only project of"]);
  });

  it("allows only files that exist and still say the word", () => {
    const stale = Object.keys(ALLOWED_FILES).filter((file) => {
      try {
        return !OLD_WORD.test(readFileSync(path.join(SRC_ROOT, file), "utf8"));
      } catch {
        return true;
      }
    });
    expect(stale, "Remove these from ALLOWED_FILES").toEqual([]);
  });
});
