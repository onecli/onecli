import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  namedButNotDeclared,
  readSpecRoutes,
  specRoutesOf,
} from "../../testing/spec-named-routes";

// A description that names a route sends a reader there. Every
// `METHOD /v2/...` in a summary or description of the written document
// must be a route the document declares.

const SHARED_FILE = resolve(import.meta.dirname, "../../../openapi/v2.json");

describe("the routes the /v2 document names in its words", () => {
  const spec = readSpecRoutes(SHARED_FILE);

  it("all exist", () => {
    expect(spec.declared.size).toBeGreaterThan(20);
    expect(spec.named.size).toBeGreaterThan(2);
    expect(namedButNotDeclared(spec.named, spec.declared)).toEqual([]);
  });

  it("control: a route that is not declared is found, with its ids blanked", () => {
    const sample = specRoutesOf({
      paths: {
        "/v2/vaults/{id}/sources": {
          get: {
            summary: "List",
            description:
              "See GET /v2/sources, GET /v2/vaults/<vaultId>/sources. and POST /v2/vaults/{id}/sources.",
          },
        },
      },
    });
    expect(namedButNotDeclared(sample.named, sample.declared)).toEqual([
      "GET /v2/sources",
      "POST /v2/vaults/{}/sources",
    ]);
  });
});
