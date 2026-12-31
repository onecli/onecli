import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "@hono/zod-openapi";

// `auth: "person"` lets in a signed-in person who belongs to no
// organization. Nothing in `v2Route` limits which route may choose it, so
// the limit is this list: the routes of the shared OpenAPI file that name
// the session-only scheme. A route added here on purpose must
// add its line here, where a reviewer sees it.
//
// The file read is the checked-in one. CI fails when it is out of date
// (`pnpm --filter @onecli/api openapi:write`), so it is what is mounted.

const HERE = dirname(fileURLToPath(import.meta.url));
const SHARED_FILE = resolve(HERE, "../../../openapi/v2.json");

const PERSON_ROUTES: string[] = [
  // Shows a chat app's request to connect to the person it was sent to.
  // The request names no organization: the person picks the vault after.
  "GET /v2/mcp-authorizations/{id}",
  // Renames you: your own user row, no organization involved.
  "PATCH /v2/me",
  // Makes your first organization, so it cannot ask for one. Capped.
  "POST /v2/organizations",
];

// Only what this check reads of an OpenAPI file. Parsed, not assumed: a
// file of another shape fails here and not as a wrong "none".
const operationSchema = z.looseObject({
  security: z.array(z.record(z.string(), z.unknown())).optional(),
});
const docSchema = z.looseObject({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
});
type Doc = z.infer<typeof docSchema>;
const METHODS = ["get", "post", "put", "patch", "delete"];

/** Every `METHOD /path` whose security names the session-only scheme. */
const personRoutesOf = (doc: Doc): string[] =>
  Object.entries(doc.paths)
    .flatMap(([path, item]) =>
      METHODS.filter(
        (method) =>
          method in item &&
          (operationSchema.parse(item[method]).security ?? []).some(
            (s) => "personSession" in s,
          ),
      ).map((method) => `${method.toUpperCase()} ${path}`),
    )
    .sort();

describe("which shared /v2 routes let in a person with no organization", () => {
  it("none", () => {
    const doc = docSchema.parse(JSON.parse(readFileSync(SHARED_FILE, "utf8")));
    expect(Object.keys(doc.paths).length).toBeGreaterThan(5);
    expect(personRoutesOf(doc)).toEqual(PERSON_ROUTES);
  });

  it("control: the check sees such a route when one is there", () => {
    const sample = docSchema.parse({
      paths: {
        "/v2/vaults": { get: { security: [{ userBearer: [] }] } },
        "/v2/sample": { post: { security: [{ personSession: [] }] } },
      },
    });
    expect(personRoutesOf(sample)).toEqual(["POST /v2/sample"]);
  });

  it("a file with no paths, or a security that is not a list, fails the parse", () => {
    expect(() => docSchema.parse({})).toThrow();
    expect(() =>
      personRoutesOf(
        docSchema.parse({
          paths: { "/v2/sample": { post: { security: "personSession" } } },
        }),
      ),
    ).toThrow();
  });
});
