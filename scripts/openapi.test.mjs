// The `/v2` OpenAPI file (packages/api/openapi/v2.json) must be current, must
// describe every mounted `/v2` route, and must not use the banned word.
// Each rule has a sample that proves it can fail.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import {
  BANNED_WORD,
  bannedWordHits,
  staleMessage,
  undescribedRoutes,
} from "./lib/openapi-check.mjs";

const ROOT = join(new URL(".", import.meta.url).pathname, "..");
const API = join(ROOT, "packages/api");
const CHECKED_IN = join(API, "openapi/v2.json");
const FIX = "pnpm --filter @onecli/api openapi:write";

let dir;
let fresh;
let routes;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "openapi-check-"));
  const docPath = join(dir, "v2.json");
  const routesPath = join(dir, "routes.json");
  execFileSync(
    join(API, "node_modules/.bin/tsx"),
    ["scripts/openapi-write.ts", docPath, "--routes", routesPath],
    { cwd: API, stdio: ["ignore", "ignore", "inherit"] },
  );
  fresh = readFileSync(docPath, "utf8");
  routes = JSON.parse(readFileSync(routesPath, "utf8"));
});

after(() => rmSync(dir, { recursive: true, force: true }));

test("the writer honours a path given without --routes", () => {
  const only = join(dir, "only.json");
  execFileSync(
    join(API, "node_modules/.bin/tsx"),
    ["scripts/openapi-write.ts", only],
    { cwd: API, stdio: ["ignore", "ignore", "inherit"] },
  );
  assert.equal(readFileSync(only, "utf8"), fresh);
});

test("the checked-in OpenAPI file is current", () => {
  const message = staleMessage(readFileSync(CHECKED_IN, "utf8"), fresh, FIX);
  assert.equal(message, null, message ?? "");
});

test("staleness: a changed file is caught, with the fix command", () => {
  const stale = fresh.replace('"title": "OneCLI API"', '"title": "Old"');
  assert.notEqual(stale, fresh);
  assert.match(staleMessage(stale, fresh, FIX) ?? "", /openapi:write/);
});

test("the file never uses the banned word", () => {
  assert.deepEqual(bannedWordHits(JSON.parse(fresh)), []);
});

test("banned word: caught in a path, a field, a schema name, an error code and a description", () => {
  const W = BANNED_WORD;
  const sample = {
    paths: { [`/v2/${W}s`]: {} },
    components: {
      schemas: {
        [`User${W[0].toUpperCase()}${W.slice(1)}`]: {
          properties: { [`${W}Id`]: { type: "string" } },
        },
        Error: { properties: { code: { enum: [`${W}_missing`] } } },
      },
    },
    info: { description: `Reads your ${W.toUpperCase()}.` },
  };
  const hits = bannedWordHits(sample);
  assert.equal(hits.length, 5, hits.join("\n"));
});

test("every mounted /v2 route is described (mounted with app.openapi)", () => {
  assert.ok(routes.length > 0, "no /v2 routes found");
  assert.deepEqual(
    undescribedRoutes(JSON.parse(fresh), routes),
    [],
    "a /v2 route was mounted with plain app.get/post/...; use app.openapi(v2Route(...))",
  );
});

test("described routes: a plain app.get route is caught", () => {
  const doc = JSON.parse(fresh);
  const withPlain = [...routes, { method: "GET", path: "/v2/plain" }];
  assert.deepEqual(undescribedRoutes(doc, withPlain), ["GET /v2/plain"]);
  const withWrongMethod = [{ method: "POST", path: "/v2/health" }];
  assert.deepEqual(undescribedRoutes(doc, withWrongMethod), [
    "POST /v2/health",
  ]);
});
