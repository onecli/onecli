import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// `McpApp` is one component for every answer that names a chat app. A
// sign-in waiting for approval always names its app. An agent session
// names one only when a chat app started it. Marking the component itself
// nullable (`.nullable()` on it does) would tell a generated client the
// first can be null too.

interface Doc {
  components: {
    schemas: Record<
      string,
      { type?: unknown; properties?: Record<string, unknown> }
    >;
  };
}

const { schemas } = (
  JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../../openapi/v2.json"),
      "utf8",
    ),
  ) as Doc
).components;

const REF = { $ref: "#/components/schemas/McpApp" };

describe("McpApp in the /v2 OpenAPI file", () => {
  it("is an object, never null", () => {
    expect(schemas.McpApp?.type).toBe("object");
  });

  it("is always there on a sign-in waiting for approval", () => {
    expect(schemas.McpAuthorization?.properties?.app).toEqual(REF);
  });

  it("is that or null on a session's starter", () => {
    expect(schemas.AgentSessionStartedBy?.properties?.mcpApp).toMatchObject({
      anyOf: [REF, { type: "null" }],
    });
  });
});
