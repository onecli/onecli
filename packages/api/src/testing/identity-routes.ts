import { readFileSync } from "node:fs";
import { z } from "@hono/zod-openapi";

/**
 * Which operations of an OpenAPI file let an identity in as itself: a
 * machine's auth key, or a device key acting as its device, or either one
 * as the key a sign-up gave. Read from each operation's `security`, which
 * `v2Route` writes from the route's auth mode (`identityBearer`,
 * `deviceBearer`, `signupKeyBearer`), so it cannot say other than what the
 * route does. A device key that acts as its person (`userBearer`) is a
 * person, and is not counted. Nothing in `v2Route` limits which route may
 * choose those modes, so the tests that pin the list read it from the
 * files.
 */

/** The security schemes under which an identity calls as itself. */
const IDENTITY_SCHEMES = ["identityBearer", "deviceBearer", "signupKeyBearer"];

// Only what this check reads of an OpenAPI file. Parsed, not assumed: a
// file of another shape fails here and not as a wrong "none".
const operationSchema = z.looseObject({
  security: z.array(z.record(z.string(), z.array(z.string()))),
});
export const openApiPathsSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
export type OpenApiPaths = z.infer<typeof openApiPathsSchema>;

const METHODS = ["get", "post", "put", "patch", "delete"];

const letsIdentityIn = (operation: unknown): boolean =>
  operationSchema
    .parse(operation)
    .security.some((way) =>
      Object.keys(way).some((scheme) => IDENTITY_SCHEMES.includes(scheme)),
    );

/** Every `METHOD /path` an identity is let in on as itself, sorted. */
export const identityRoutesOf = (doc: OpenApiPaths): string[] =>
  Object.entries(doc.paths)
    .flatMap(([path, item]) =>
      METHODS.filter(
        (method) => method in item && letsIdentityIn(item[method]),
      ).map((method) => `${method.toUpperCase()} ${path}`),
    )
    .sort();

/** An OpenAPI file read from disk, parsed for this check. */
export const readOpenApiPaths = (file: string): OpenApiPaths =>
  openApiPathsSchema.parse(JSON.parse(readFileSync(file, "utf8")));
