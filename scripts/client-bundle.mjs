// What a web build's browser code must never carry: the database client.
// Two checks share this file.
//
// - findDbImportChains(root): a static walk. From every "use client" file in
//   apps/web/src it follows value imports (type-only ones are erased by the
//   compiler, so they are skipped) through the web app and @onecli/api, and
//   reports each chain that reaches @onecli/db.
// - scanClientChunks(appDir): after `next build`, counts the database
//   markers in .next/static/chunks. Run as a script it exits 1 on any, and
//   also asks that the server graph holds them (a positive control, so a
//   renamed marker cannot pass by matching nothing).
//
// Usage: node scripts/client-bundle.mjs [apps/web]

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Strings only the database client code carries. */
export const DB_MARKERS = Object.freeze([
  // packages/db/src/index.ts builds DATABASE_URL from these.
  { name: "db url assembly", pattern: /DB_PASSWORD/ },
  // The client itself (minified: `new G.PrismaClient`).
  { name: "new PrismaClient", pattern: /new [\w$.]*PrismaClient\b/ },
  // Prisma's browser stub, which a bundler picks for the browser.
  { name: "prisma browser stub", pattern: /unable to run in this browser/ },
]);

const EXTENSIONS = [".ts", ".tsx", ".js", ".mjs"];

const resolveFile = (base) => {
  for (const ext of ["", ...EXTENSIONS]) {
    const file = base + ext;
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  for (const ext of EXTENSIONS) {
    const file = join(base, "index" + ext);
    if (existsSync(file)) return file;
  }
  return null;
};

/** Each specifier a file imports or re-exports as a value. */
export const valueImports = (source) => {
  const specs = [];
  const re =
    /(?:^|[;\n])\s*(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*["']([^"']+)["']|(?:^|[;\n])\s*import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of source.matchAll(re)) {
    if (m[5] || m[6]) {
      specs.push(m[5] ?? m[6]);
      continue;
    }
    if (m[2]) continue; // import type / export type
    const clause = m[3].trim();
    const braces = clause.match(/^\{([\s\S]*)\}$/);
    if (braces) {
      const names = braces[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (names.length > 0 && names.every((n) => n.startsWith("type "))) {
        continue;
      }
    }
    specs.push(m[4]);
  }
  return specs;
};

/** The file a specifier names, or "db", or null for anything outside the
 * web app and the api package (npm modules, other packages). */
const resolveSpecifier = (spec, from, repo) => {
  if (spec === "@onecli/db" || spec.startsWith("@onecli/db/")) return "db";
  if (spec.startsWith("@onecli/api/")) {
    return resolveFile(
      join(repo, "packages/api/src", spec.slice("@onecli/api/".length)),
    );
  }
  if (spec === "@onecli/api") {
    return resolveFile(join(repo, "packages/api/src/index"));
  }
  if (spec.startsWith("@/")) {
    return resolveFile(join(repo, "apps/web/src", spec.slice(2)));
  }
  if (spec.startsWith(".")) return resolveFile(resolve(dirname(from), spec));
  return null;
};

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.(tsx?|jsx?)$/.test(entry.name)) out.push(path);
  }
  return out;
};

const isTest = (file) => /\.test\.[tj]sx?$/.test(file);

const directive = (name) =>
  new RegExp(
    `^\\s*(?:\\/\\/[^\\n]*\\n\\s*|\\/\\*[\\s\\S]*?\\*\\/\\s*)*["']${name}["']`,
  );
const isClientFile = (source) => directive("use client").test(source);
// A "use server" module reaches the browser as call stubs only: Next keeps
// its body, and everything it imports, on the server. The walk stops there.
const isServerActions = (source) => directive("use server").test(source);

/** Every chain from a "use client" file to @onecli/db, as repo-relative
 * paths ending in "@onecli/db". Empty when the browser code is clean. */
export const findDbImportChains = (repo) => {
  const sources = new Map();
  const read = (file) => {
    if (!sources.has(file)) sources.set(file, readFileSync(file, "utf8"));
    return sources.get(file);
  };
  // file -> chain to db (array) or null; memoised across roots.
  const memo = new Map();
  const reach = (file, stack) => {
    if (memo.has(file)) return memo.get(file);
    if (stack.has(file)) return null;
    stack.add(file);
    let found = null;
    for (const spec of valueImports(read(file))) {
      const target = resolveSpecifier(spec, file, repo);
      if (target === "db") {
        found = ["@onecli/db"];
        break;
      }
      if (!target || isTest(target) || isServerActions(read(target))) continue;
      const rest = reach(target, stack);
      if (rest) {
        found = [relative(repo, target), ...rest];
        break;
      }
    }
    stack.delete(file);
    memo.set(file, found);
    return found;
  };
  const chains = [];
  for (const file of walk(join(repo, "apps/web/src"))) {
    if (isTest(file) || !isClientFile(read(file))) continue;
    const rest = reach(file, new Set());
    if (rest) chains.push([relative(repo, file), ...rest]);
  }
  return chains;
};

const countIn = (dir) => {
  const counts = Object.fromEntries(DB_MARKERS.map((m) => [m.name, 0]));
  if (!existsSync(dir)) return null;
  for (const file of walk(dir)) {
    const text = readFileSync(file, "utf8");
    for (const m of DB_MARKERS) {
      const g = new RegExp(m.pattern.source, "g");
      counts[m.name] += (text.match(g) ?? []).length;
    }
  }
  return counts;
};

/** Marker counts in the client chunks and in the server graph. */
export const scanClientChunks = (appDir) => ({
  client: countIn(join(appDir, ".next/static/chunks")),
  server: countIn(join(appDir, ".next/server")),
});

const main = (args) => {
  const appDir = resolve(args[0] ?? "apps/web");
  const { client, server } = scanClientChunks(appDir);
  if (!client || !server) {
    console.error(`no build output under ${appDir}/.next: run next build`);
    return 2;
  }
  let failed = false;
  for (const m of DB_MARKERS) {
    console.log(
      `${m.name}: client ${client[m.name]}, server ${server[m.name]}`,
    );
    if (client[m.name] > 0) failed = true;
  }
  if (failed) {
    console.error(
      "database client code is in the browser bundle: a client-reachable module imports @onecli/db (node --test scripts/client-bundle.test.mjs names the import chain)",
    );
    return 1;
  }
  // The url assembly is the marker the server graph always holds. The
  // other two depend on how Prisma is bundled on the server.
  if (server["db url assembly"] === 0) {
    console.error(
      "positive control failed: the db url assembly is not in the server graph (was the marker renamed?)",
    );
    return 1;
  }
  return 0;
};

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main(process.argv.slice(2));
