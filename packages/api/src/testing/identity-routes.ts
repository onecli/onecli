import { readFileSync } from "node:fs";
import { z } from "@hono/zod-openapi";

/**
 * Which operations of an OpenAPI file let an identity's auth key in: those
 * whose `x-onecli-access` names the identity. Nothing in `v2Route` limits
 * which route may choose `auth: "identity"` or `"userOrIdentity"`, so the
 * tests that pin the list read it from the files.
 */

// Only what this check reads of an OpenAPI file. Parsed, not assumed: a
// file of another shape fails here and not as a wrong "none".
const operationSchema = z.looseObject({
  "x-onecli-access": z.object({ credentials: z.array(z.string()) }),
});
export const openApiPathsSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
export type OpenApiPaths = z.infer<typeof openApiPathsSchema>;

const METHODS = ["get", "post", "put", "patch", "delete"];

/** Every `METHOD /path` an identity's auth key is let in on, sorted. */
export const identityRoutesOf = (doc: OpenApiPaths): string[] =>
  Object.entries(doc.paths)
    .flatMap(([path, item]) =>
      METHODS.filter(
        (method) =>
          method in item &&
          operationSchema
            .parse(item[method])
            ["x-onecli-access"].credentials.includes("identity"),
      ).map((method) => `${method.toUpperCase()} ${path}`),
    )
    .sort();

/** An OpenAPI file read from disk, parsed for this check. */
export const readOpenApiPaths = (file: string): OpenApiPaths =>
  openApiPathsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
