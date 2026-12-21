import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  identityRoutesOf,
  openApiPathsSchema,
  readOpenApiPaths,
} from "../../testing/identity-routes";

// An identity, calling as itself (a machine's auth key, or a device key
// acting as its device), may call these routes and no other. Nothing in
// `v2Route` limits which route may choose `auth: "identity"`, `"device"`,
// `"signupKey"` or `"userOrIdentity"`, so the limit is this list: the
// routes of the shared OpenAPI file whose security lets an identity in. A
// route opened to an identity on purpose must add its line here, where a
// reviewer sees it.
// The private file is pinned to none, beside it.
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
  // The calling device signs itself out (a device key only).
  "DELETE /v2/me/device",
  // The agent's own sign-up, by the key it gave (a device's or a
  // machine's): it reads it, changes what it asked for before the claim,
  // deletes it, and fetches the key of the other kind when the person
  // claimed it as that.
  "DELETE /v2/signups/me",
  "GET /v2/agent-sessions",
  "GET /v2/agent-sessions/{id}",
  // Itself.
  "GET /v2/identity",
  "GET /v2/signups/me",
  // The vaults it reaches and what they hold, to choose for a session.
  "GET /v2/vaults",
  "GET /v2/vaults/{id}",
  "GET /v2/vaults/{id}/services",
  "GET /v2/vaults/{id}/sources",
  "PATCH /v2/agent-sessions/{id}",
  "PATCH /v2/signups/me",
  "POST /v2/agent-sessions",
  "POST /v2/signups/me/key",
  "PUT /v2/agent-sessions/{id}/services/{serviceId}",
];

describe("which shared /v2 routes an identity may call as itself", () => {
  it("these seventeen, and no other", () => {
    const doc = readOpenApiPaths(SHARED_FILE);
    expect(Object.keys(doc.paths).length).toBeGreaterThan(5);
    expect(identityRoutesOf(doc)).toEqual(IDENTITY_ROUTES);
  });

  it("control: the check sees such a route when one is there", () => {
    const access = (...schemes: string[]) => ({
      security: schemes.map((scheme) => ({ [scheme]: [] })),
    });
    const sample = openApiPathsSchema.parse({
      paths: {
        "/v2/keys": { get: access("userBearer") },
        "/v2/sample": {
          get: access("userBearer"),
          post: access("userBearer", "identityBearer"),
          delete: access("deviceBearer"),
        },
      },
    });
    expect(identityRoutesOf(sample)).toEqual([
      "DELETE /v2/sample",
      "POST /v2/sample",
    ]);
  });

  it("a route that does not say who may call it fails the parse", () => {
    expect(() =>
      identityRoutesOf(
        openApiPathsSchema.parse({ paths: { "/v2/sample": { get: {} } } }),
      ),
    ).toThrow();
  });
});
