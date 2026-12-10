import { describe, expect, it } from "vitest";
import { inOrganization } from "./in-organization";

describe("naming the organization of a call", () => {
  it("is the one header, with the id as given", () => {
    expect(inOrganization("org-1")).toEqual({
      headers: { "X-Organization-Id": "org-1" },
    });
  });

  // The API reads an empty organization as the person's default one.
  it.each(["", " ", "\t\n"])("throws on an empty id (%j)", (id) => {
    expect(() => inOrganization(id)).toThrow("No organization to ask in.");
  });
});
