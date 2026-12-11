import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  identityRoutesOf,
  openApiPathsSchema,
  readOpenApiPaths,
} from "../../testing/identity-routes";

// An identity's auth key may call these routes and no other. Nothing in
// `v2Route` limits which route may choose `auth: "identity"` or
// `"userOrIdentity"`, so the limit is this list: the routes of the shared
// OpenAPI file whose `x-onecli-access` names the identity. A route opened
// to an identity on purpose must add its line here, where a reviewer sees
// it. The private file is pinned to none, beside it.
//
// The file read is the checked-in one. CI fails when it is out of date
// (`pnpm --filter @onecli/api openapi:write`), so it is what is mounted.

const HERE = dirname(fileURLToPath(import.meta.url));
const SHARED_FILE = resolve(HERE, "../../../openapi/v2.json");

const IDENTITY_ROUTES: string[] = [
  // The agent sessions it started: start, list, read, change, end, and
  // their services.
  "DELETE /v2/agent-sessions/{id}",
  "DELETE /v2/agent-sessions/{id}/services/{serviceId}",
  // The calling auth key revokes itself.
  "DELETE /v2/identity/auth-key",
  "GET /v2/agent-sessions",
  "GET /v2/agent-sessions/{id}",
  // Itself.
  "GET /v2/identity",
  // The vaults it reaches and what they hold, to choose for a session.
  "GET /v2/vaults",
  "GET /v2/vaults/{id}",
  "GET /v2/vaults/{id}/services",
  "GET /v2/vaults/{id}/sources",
  "PATCH /v2/agent-sessions/{id}",
  "POST /v2/agent-sessions",
  "PUT /v2/agent-sessions/{id}/services/{serviceId}",
];

describe("which shared /v2 routes an identity's auth key may call", () => {
  it("these thirteen, and no other", () => {
    const doc = readOpenApiPaths(SHARED_FILE);
    expect(Object.keys(doc.paths).length).toBeGreaterThan(5);
    expect(identityRoutesOf(doc)).toEqual(IDENTITY_ROUTES);
  });

  it("control: the check sees such a route when one is there", () => {
    const access = (...credentials: string[]) => ({
      "x-onecli-access": { credentials },
    });
    const sample = openApiPathsSchema.parse({
      paths: {
        "/v2/keys": { get: access("key", "personSession") },
        "/v2/sample": {
          get: access("key", "personSession"),
          post: access("key", "personSession", "identity"),
        },
      },
    });
    expect(identityRoutesOf(sample)).toEqual(["POST /v2/sample"]);
  });

  it("a route that does not say who may call it fails the parse", () => {
    expect(() =>
      identityRoutesOf(
        openApiPathsSchema.parse({ paths: { "/v2/sample": { get: {} } } }),
      ),
    ).toThrow();
  });
});
