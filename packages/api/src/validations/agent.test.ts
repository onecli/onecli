import { describe, expect, it } from "vitest";
import { IDENTIFIER_REGEX, updateAgentSchema } from "./agent";

describe("IDENTIFIER_REGEX", () => {
  it("accepts a valid identifier and refuses a malformed one", () => {
    expect(IDENTIFIER_REGEX.test("agent-1")).toBe(true);
    expect(IDENTIFIER_REGEX.test("Not Valid")).toBe(false);
    expect(IDENTIFIER_REGEX.test("-leading")).toBe(false);
  });
});

describe("updateAgentSchema", () => {
  it("is a rename: a name is required and trimmed", () => {
    expect(updateAgentSchema.safeParse({}).success).toBe(false);
    expect(updateAgentSchema.safeParse({ name: "  " }).success).toBe(false);
    expect(updateAgentSchema.parse({ name: "  Renamed " })).toEqual({
      name: "Renamed",
    });
  });
});
