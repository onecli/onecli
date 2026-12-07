import { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { sortKeys } from "../sort-keys";
import { createV2App } from "./app";
import { flaggedPatterns } from "./pattern-flags";

/**
 * The shared `/v2` app as the OpenAPI file sees it: only the shared routes,
 * under their `/v2` paths. A build's own routes never reach `createV2App`.
 */
const publicV2 = () => {
  const outer = new OpenAPIHono<ApiEnv>();
  outer.route("/v2", createV2App({ version: "0.0.0" }));
  return outer;
};

/** An app's OpenAPI 3.1 document as file text: keys sorted, one newline. */
export const documentTextOf = (
  app: OpenAPIHono<ApiEnv>,
  info: { title: string; version: string; description: string },
): string => {
  const doc = app.getOpenAPI31Document({ openapi: "3.1.0", info });
  const flagged = flaggedPatterns(doc);
  if (flagged.length > 0) {
    throw new Error(
      `A regex flag cannot go into an OpenAPI pattern. Spell the regex out with no flag:\n${flagged.join("\n")}`,
    );
  }
  return `${JSON.stringify(sortKeys(doc), null, 2)}\n`;
};

/** The OpenAPI 3.1 file, as the exact text written to `openapi/v2.json`. */
export const openApiDocumentText = (): string =>
  documentTextOf(publicV2(), {
    title: "OneCLI API",
    version: "2",
    description: "The OneCLI REST API, version 2.",
  });

/** Every route mounted on the `/v2` app: method and path, `{param}` form. */
export const mountedV2Routes = (): { method: string; path: string }[] =>
  mountedRoutesOf(publicV2());

/** Every route mounted on an app: method and path, `{param}` form. */
export const mountedRoutesOf = (
  app: OpenAPIHono<ApiEnv>,
): { method: string; path: string }[] => {
  const seen = new Set<string>();
  const out: { method: string; path: string }[] = [];
  for (const r of app.routes) {
    const path = r.path.replace(/:([^/]+)/g, "{$1}");
    const key = `${r.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method: r.method, path });
  }
  return out.sort((a, b) =>
    `${a.path} ${a.method}` < `${b.path} ${b.method}` ? -1 : 1,
  );
};
