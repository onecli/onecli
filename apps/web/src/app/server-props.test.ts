import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * A route's `page.tsx`, `layout.tsx`, `loading.tsx`, `not-found.tsx` and
 * `template.tsx` are server components, and so is every module they reach
 * that has no "use client". When such a module draws a client component,
 * React sends that component's props over the wire, and a function cannot
 * go: the route fails to render (Next: "Functions cannot be passed
 * directly to Client Components"). A unit test renders a skeleton or a
 * screen in the browser's tree, where any prop goes, so it cannot see
 * this. This test reads the modules instead: no function, and no
 * component, handed from server code to a client component.
 */

const here = import.meta.dirname;
const web = join(here, "../..");

const config = ts.parseJsonConfigFileContent(
  ts.readConfigFile(join(web, "tsconfig.json"), ts.sys.readFile).config,
  ts.sys,
  web,
);

const resolve = (spec: string, from: string) =>
  ts.resolveModuleName(spec, from, config.options, ts.sys).resolvedModule
    ?.resolvedFileName;

const ours = (file: string) =>
  !file.includes(`${sep}node_modules${sep}`) && !file.endsWith(".d.ts");

const sourceOf = (file: string) =>
  ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );

const isClient = (file: string) => {
  const [first] = sourceOf(file).statements;
  return (
    first !== undefined &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === "use client"
  );
};

/** The files Next renders as server components of a route. (`error.tsx`
 *  is a client component by Next's rule.) */
const ROUTE_FILES = new Set([
  "page.tsx",
  "layout.tsx",
  "loading.tsx",
  "not-found.tsx",
  "template.tsx",
]);

const routeFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) routeFiles(full, out);
    else if (ROUTE_FILES.has(entry)) out.push(full);
  }
  return out;
};

/** Is `node` a value no wire can carry: a function, or a binding that
 *  holds one (a local function, or an imported component or helper)? */
const carriesFunction = (
  node: ts.Expression,
  localFunctions: Set<string>,
  imported: Set<string>,
) => {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  if (!ts.isIdentifier(node)) return false;
  return localFunctions.has(node.text) || imported.has(node.text);
};

/** What `file` hands a client component that no wire can carry, and the
 *  server modules it draws from, to read next. */
const read = (file: string): { found: string[]; next: string[] } => {
  const source = sourceOf(file);
  const clientNames = new Set<string>();
  const imported = new Set<string>();
  const localFunctions = new Set<string>();
  const next: string[] = [];

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (!clause || clause.isTypeOnly) continue;
      const spec = statement.moduleSpecifier;
      if (!ts.isStringLiteral(spec)) continue;
      const target = resolve(spec.text, file);
      const names: string[] = [];
      if (clause.name) names.push(clause.name.text);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamedImports(bindings))
        for (const element of bindings.elements)
          if (!element.isTypeOnly) names.push(element.name.text);
      // A capitalised name is a component (or an icon); words and
      // classes (SHOUTED names) are strings.
      for (const name of names)
        if (/^[A-Z]/.test(name) && !/^[A-Z0-9_]+$/.test(name))
          imported.add(name);
      if (!target || !ours(target)) continue;
      if (isClient(target)) for (const name of names) clientNames.add(name);
      else next.push(target);
    } else if (ts.isFunctionDeclaration(statement) && statement.name) {
      localFunctions.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (
          ts.isIdentifier(declaration.name) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        )
          localFunctions.add(declaration.name.text);
      }
    }
  }

  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      clientNames.has(node.tagName.text)
    ) {
      for (const attribute of node.attributes.properties) {
        if (!ts.isJsxAttribute(attribute)) continue;
        const value = attribute.initializer;
        if (!value || !ts.isJsxExpression(value) || !value.expression) continue;
        if (carriesFunction(value.expression, localFunctions, imported))
          out.push(
            `${relative(web, file)}: <${node.tagName.text} ${attribute.name.getText(source)}={…}>`,
          );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { found: out, next };
};

describe("the app's routes, as server components", () => {
  it("hand no function or component to a client component", () => {
    const seen = new Set<string>();
    const found: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const { found: here, next } = read(file);
      found.push(...here);
      next.forEach(walk);
    };
    const routes = routeFiles(here).filter((file) => !isClient(file));
    expect(routes.length).toBeGreaterThan(60);
    for (const file of routes) walk(file);
    // The walk reached the skeletons and screens, not only the route files.
    expect(seen.size).toBeGreaterThan(routes.length * 2);
    expect(found).toEqual([]);
  });
});
