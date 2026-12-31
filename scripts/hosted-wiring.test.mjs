// Hosted boot tests must supply build behaviour as well as hooks.
// This is a source guard, not control-flow proof: an explicit installer in the
// same file counts. Follow relative imports only into test/suite helpers, so a
// production entrypoint cannot accidentally bless a test's bare hooks.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const isTest = (file) =>
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|-suite\.ts$|\/(?:tests?|testing)\/.*\.[cm]?[jt]sx?$)/.test(
    file,
  );
const nameOf = (node) => {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node))
    return nameOf(node.argumentExpression);
  return undefined;
};
const walk = (node, visit) => {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
};
const unwrap = (node) => {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node))
  )
    node = node.expression;
  return node;
};

const inspect = (files) => {
  const sources = new Map(
    [...files].map(([file, text]) => [
      file,
      ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true),
    ]),
  );
  const resolveImport = (from, specifier) => {
    if (!specifier.startsWith(".")) return undefined;
    const base = resolve("/", dirname(from), specifier)
      .slice(1)
      .replace(/\.js$/, "");
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find(
      (path) => sources.has(path),
    );
  };
  const bindings = new Map();
  const imports = new Map();
  for (const [file, source] of sources) {
    const locals = new Map();
    const deps = new Set();
    walk(source, (node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const target = resolveImport(file, node.moduleSpecifier.text);
        if (target) deps.add(target);
        const named = node.importClause?.namedBindings;
        if (target && named && ts.isNamedImports(named))
          for (const entry of named.elements)
            locals.set(entry.name.text, {
              file: target,
              imported: (entry.propertyName ?? entry.name).text,
            });
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name))
          locals.set(node.name.text, { file, value: node.initializer });
        const init = ts.isAwaitExpression(node.initializer)
          ? node.initializer.expression
          : node.initializer;
        if (
          ts.isObjectBindingPattern(node.name) &&
          ts.isCallExpression(init) &&
          init.expression.kind === ts.SyntaxKind.ImportKeyword &&
          ts.isStringLiteral(init.arguments[0])
        ) {
          const target = resolveImport(file, init.arguments[0].text);
          if (target) {
            deps.add(target);
            for (const entry of node.name.elements)
              locals.set(entry.name.getText(source), {
                file: target,
                imported: (entry.propertyName ?? entry.name).getText(source),
              });
          }
        }
      }
    });
    bindings.set(file, locals);
    imports.set(file, deps);
  }
  const property = (file, input, key, seen = new Set()) => {
    const node = unwrap(input);
    if (!node || seen.has(node)) return undefined;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const binding = bindings.get(file)?.get(node.text);
      if (!binding) return undefined;
      if (binding.imported) {
        const value = bindings.get(binding.file)?.get(binding.imported)?.value;
        return property(binding.file, value, key, seen);
      }
      return property(binding.file, binding.value, key, seen);
    }
    // Either arm of a ternary may carry the hooks: a suite that picks its
    // options by a flag still boots with whichever arm the flag selects.
    // So the hooks are found in either arm, and what they must hold
    // (capabilities) is asked of both.
    if (ts.isConditionalExpression(node)) {
      const arms = [node.whenTrue, node.whenFalse].map((arm) =>
        property(file, arm, key, new Set(seen)),
      );
      if (key === "capabilities")
        return arms.every(Boolean) ? arms[0] : undefined;
      return arms[0] ?? arms[1];
    }
    // A helper that builds the hooks (a door the suites share): what it
    // returns is what is passed, so the key must be in every object it
    // returns. A call that cannot be followed to such a helper proves
    // nothing, and is read as hooks without the key.
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (!ts.isIdentifier(callee)) return undefined;
      const local = bindings.get(file)?.get(callee.text);
      const made = local?.imported
        ? bindings.get(local.file)?.get(local.imported)
        : local;
      const helper = unwrap(made?.value);
      if (
        !helper ||
        !(ts.isArrowFunction(helper) || ts.isFunctionExpression(helper))
      )
        return undefined;
      // Every return of the helper itself, at any depth, but not those
      // of a function written inside it.
      const returned = [];
      const collect = (inner) => {
        if (ts.isReturnStatement(inner)) returned.push(inner.expression);
        else if (!ts.isFunctionLike(inner)) ts.forEachChild(inner, collect);
      };
      if (ts.isBlock(helper.body)) ts.forEachChild(helper.body, collect);
      else returned.push(helper.body);
      const found = returned.map(
        (value) => value && property(made.file, value, key, new Set(seen)),
      );
      return found.length && found.every(Boolean) ? found.at(-1) : undefined;
    }
    if (!ts.isObjectLiteralExpression(node)) return undefined;
    let result;
    for (const entry of node.properties) {
      if (ts.isSpreadAssignment(entry))
        result = property(file, entry.expression, key, new Set(seen)) ?? result;
      else if (nameOf(entry.name) === key)
        result = {
          file,
          node: ts.isPropertyAssignment(entry) ? entry.initializer : entry.name,
        };
    }
    return result;
  };
  const callName = (file, expression) => {
    const name = nameOf(expression);
    return bindings.get(file)?.get(name)?.imported ?? name;
  };
  const issues = new Set();
  for (const [entry, source] of sources) {
    if (!isTest(entry)) continue;
    let hosted = false;
    walk(source, (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ["EDITION", "NEXT_PUBLIC_EDITION"].includes(nameOf(node.left)) &&
        ts.isStringLiteralLike(node.right) &&
        node.right.text === "cloud" &&
        node.left.getText(source).startsWith("process.env")
      )
        hosted = true;
      if (
        ts.isCallExpression(node) &&
        nameOf(node.expression) === "stubEnv" &&
        ["EDITION", "NEXT_PUBLIC_EDITION"].includes(
          nameOf(node.arguments[0]),
        ) &&
        nameOf(node.arguments[1]) === "cloud"
      )
        hosted = true;
    });
    if (!hosted) continue;
    const visited = new Set();
    const check = (file, inheritedInstall = false) => {
      if (visited.has(file)) return;
      visited.add(file);
      const current = sources.get(file);
      let installed = inheritedInstall;
      walk(current, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = callName(file, node.expression);
        if (
          name === "installTestCapabilities" &&
          node.arguments[0]?.kind === ts.SyntaxKind.TrueKeyword
        )
          installed = true;
        if (
          name === "installBuildCapabilities" &&
          node.arguments.length &&
          !["undefined", "null"].includes(unwrap(node.arguments[0]).getText())
        )
          installed = true;
      });
      walk(current, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = callName(file, node.expression);
        let hooks;
        if (name === "createApiApp")
          hooks = property(file, node.arguments[1], "hooks");
        if (name === "ensureEditionDefaults" && node.arguments.length)
          hooks = { file, node: node.arguments[0] };
        if (!hooks || installed) return;
        const capabilities = property(hooks.file, hooks.node, "capabilities");
        if (
          capabilities &&
          !["undefined", "null"].includes(unwrap(capabilities.node).getText())
        )
          return;
        const { line } = current.getLineAndCharacterOfPosition(
          node.getStart(current),
        );
        issues.add(
          `${file}:${line + 1}: ${name} passes hooks without capabilities (hosted entry: ${entry})`,
        );
      });
      for (const dependency of imports.get(file))
        if (isTest(dependency)) check(dependency, installed);
    };
    check(entry);
  }
  return [...issues].sort();
};

const pin = 'process.env.EDITION = "cloud";';
const fixture = (body, extra = {}) =>
  new Map([
    ["tests/hosted.test.ts", `${pin}\n${body}`],
    ...Object.entries(extra),
  ]);

test("hosted boot wiring rejects missing capabilities, including suite delegation", () => {
  for (const body of [
    "createApiApp(session, { hooks: { routes } });",
    "ensureEditionDefaults({ accessCheck });",
    "const hooks = { routes }; createApiApp(session, { hooks });",
    "createApiApp(session, { hooks: { capabilities: undefined, routes } });",
    "installBuildCapabilities(undefined); ensureEditionDefaults({ routes });",
    "installTestCapabilities(false); ensureEditionDefaults({ routes });",
    "createApiApp(session, { hooks: { capabilities: (null), routes } });",
    "// capabilities: privateBuildCapabilities\nensureEditionDefaults({ routes });",
    "createApiApp(session, flag ? { hooks: { accessCheck } } : {});",
    // A helper that builds the hooks is read through to what it returns.
    "const door = () => ({ routes }); createApiApp(session, { hooks: door() });",
    "const door = () => ({ capabilities: undefined, routes }); createApiApp(session, { hooks: door() });",
    "const base = { routes }; const door = () => ({ ...base, ...extra() }); createApiApp(session, { hooks: door() });",
    "const door = (flat) => { if (flat) return { routes }; return { capabilities: privateBuildCapabilities }; }; createApiApp(session, { hooks: door() });",
    "const door = () => { const hooks = { capabilities: privateBuildCapabilities }; use(hooks); }; createApiApp(session, { hooks: door() });",
    // A call that cannot be followed proves nothing.
    "createApiApp(session, { hooks: someHooks() });",
    "createApiApp(session, { hooks: doors.build() });",
    // A choice of hooks: each arm is held, not the first that passes.
    "const door = () => ({ capabilities: privateBuildCapabilities }); createApiApp(session, { hooks: flag ? { routes } : door() });",
    "const door = () => ({ capabilities: privateBuildCapabilities }); createApiApp(session, { hooks: flag ? door() : { routes } });",
  ])
    assert.equal(inspect(fixture(body)).length, 1, body);
  // The suites' own shape: the door in a helper file, loaded in beforeAll.
  const throughDoor = (door) =>
    fixture(
      'const { testHooks } = await import("./testing/door.js"); createApiApp(session, { hooks: testHooks() });',
      {
        "tests/testing/door.ts": `import { buildHooks } from "../../build-hooks.js"; export const testHooks = (overrides = {}) => ({ ...buildHooks, routes, ...withReasons(overrides) });`,
        "build-hooks.ts": door,
      },
    );
  assert.equal(
    inspect(throughDoor("export const buildHooks = { accessCheck };")).length,
    1,
  );
  assert.deepEqual(
    inspect(
      throughDoor(
        "export const buildHooks = { accessCheck, capabilities: privateBuildCapabilities };",
      ),
    ),
    [],
  );
  const delegated = fixture(
    'import { suite } from "./boot-suite.js"; suite();',
    {
      "tests/boot-suite.ts":
        "export const suite = () => createApiApp(session, { hooks: { routes } });",
    },
  );
  assert.match(inspect(delegated).join("\n"), /boot-suite\.ts:1: createApiApp/);
  assert.equal(
    inspect(
      new Map([
        [
          "tests/hosted.test.ts",
          'vi.stubEnv("EDITION", "cloud"); ensureEditionDefaults({ routes });',
        ],
      ]),
    ).length,
    1,
  );
  assert.equal(
    inspect(
      fixture(
        'import { createApiApp as boot } from "../app.js"; boot(session, { hooks: { routes } });',
        { "app.ts": "export const createApiApp = () => {};" },
      ),
    ).length,
    1,
  );
  assert.equal(
    inspect(
      fixture(
        "const defaults = { capabilities: privateBuildCapabilities }; ensureEditionDefaults({ ...defaults, capabilities: undefined });",
      ),
    ).length,
    1,
  );
});

test("hosted boot wiring accepts explicit private and public build behaviour", () => {
  for (const body of [
    "ensureEditionDefaults({ capabilities: privateBuildCapabilities, routes });",
    "const hooks = { capabilities: testCapabilities(true), routes }; createApiApp(session, { hooks });",
    "installTestCapabilities(true); ensureEditionDefaults({ routes });",
    "installBuildCapabilities(testCapabilities(true)); createApiApp(session, { hooks: { routes } });",
    "createApiApp(session);",
    'const text = "ensureEditionDefaults({ routes })";',
    "const base = { capabilities: privateBuildCapabilities }; ensureEditionDefaults({ ...base, routes });",
    // A helper that gives capabilities in every object it returns.
    "const door = () => ({ capabilities: privateBuildCapabilities, routes }); createApiApp(session, { hooks: door() });",
    "const door = (because) => { if (!because) throw new Error(); return { capabilities: privateBuildCapabilities, ...extra() }; }; createApiApp(session, { hooks: door('why') });",
    "const full = () => ({ capabilities: privateBuildCapabilities, routes }); const flat = () => ({ capabilities: privateBuildCapabilities }); createApiApp(session, { hooks: roleChecks ? full() : flat() });",
    "const door = () => { const inner = () => { return { routes }; }; return { capabilities: privateBuildCapabilities, inner }; }; createApiApp(session, { hooks: door() });",
  ])
    assert.deepEqual(inspect(fixture(body)), [], body);
  assert.deepEqual(
    inspect(
      new Map([
        [
          "tests/self.test.ts",
          'process.env.EDITION = "onprem"; ensureEditionDefaults({ routes });',
        ],
      ]),
    ),
    [],
  );
  assert.deepEqual(
    inspect(
      fixture(
        // Built at run time so this file holds no literal import of the
        // private folder (a guard reads sources as text).
        `import { apiHooks } from "${["..", "private", "hooks.js"].join("/")}"; ensureEditionDefaults(apiHooks);`,
        {
          "private/hooks.ts":
            "export const apiHooks = { capabilities: privateBuildCapabilities, routes };",
        },
      ),
    ),
    [],
  );
  assert.deepEqual(
    inspect(
      fixture('import { suite } from "./boot-suite.js"; suite();', {
        "tests/boot-suite.ts":
          "export const suite = () => createApiApp(session, { hooks: { capabilities: privateBuildCapabilities, routes } });",
      }),
    ),
    [],
  );
  assert.deepEqual(
    inspect(
      fixture(
        'installTestCapabilities(true); import { suite } from "./boot-suite.js"; suite();',
        {
          "tests/boot-suite.ts":
            "export const suite = () => ensureEditionDefaults({ routes });",
        },
      ),
    ),
    [],
  );
});

test("planted omission is caught and the source bytes restore exactly", () => {
  const file = "tests/hosted.test.ts";
  const directory = mkdtempSync(resolve(tmpdir(), "hosted-wiring-"));
  const diskFile = resolve(directory, "hosted.test.ts");
  const original = Buffer.from(
    `${pin}\ncreateApiApp(session, { hooks: { capabilities: privateBuildCapabilities, routes } });\n`,
  );
  const load = () => new Map([[file, readFileSync(diskFile, "utf8")]]);
  writeFileSync(diskFile, original);
  try {
    assert.deepEqual(inspect(load()), []);
    try {
      writeFileSync(
        diskFile,
        original
          .toString()
          .replace("capabilities: privateBuildCapabilities, ", ""),
      );
      assert.equal(inspect(load()).length, 1);
    } finally {
      writeFileSync(diskFile, original);
    }
    assert.deepEqual(readFileSync(diskFile), original);
    assert.deepEqual(inspect(load()), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("real hosted test tree supplies build capabilities with hooks", () => {
  const paths = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT })
    .toString()
    .split("\0")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const files = new Map(
    paths.map((file) => [file, readFileSync(resolve(ROOT, file), "utf8")]),
  );
  assert.deepEqual(
    inspect(files),
    [],
    "Hosted tests must pass capabilities in hooks or explicitly install testCapabilities before boot.\n",
  );
});
