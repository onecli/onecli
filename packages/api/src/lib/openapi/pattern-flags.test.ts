import { z } from "@hono/zod-openapi";
import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import { flaggedPatterns } from "./pattern-flags";

/** The OpenAPI file of one route whose body holds `regex`. */
const documentWith = (regex: RegExp) => {
  const app = new OpenAPIHono();
  app.openapi(
    createRoute({
      method: "post",
      path: "/x",
      request: {
        body: {
          content: {
            "application/json": {
              schema: z.object({ name: z.string().regex(regex) }),
            },
          },
        },
      },
      responses: { 204: { description: "Done." } },
    }),
    (c) => c.body(null, 204),
  );
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "t", version: "1" },
  });
};

describe("flaggedPatterns", () => {
  it("finds a flag the generator left in a pattern (the control)", () => {
    expect(flaggedPatterns(documentWith(/[a-z0-9]/i))).toEqual([
      "/paths/~1x/post/requestBody/content/application~1json/schema/properties/name/pattern: [a-z0-9]/i",
    ]);
    expect(flaggedPatterns(documentWith(/^[^\p{Cc}]+$/u))).toHaveLength(1);
  });

  it("passes a pattern with no flag, also one that ends in an escaped slash", () => {
    expect(flaggedPatterns(documentWith(/[a-zA-Z0-9]/))).toEqual([]);
    expect(flaggedPatterns(documentWith(/^a\/i/))).toEqual([]);
  });
});
