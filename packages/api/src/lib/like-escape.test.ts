import { describe, expect, it } from "vitest";
import { escapeLike } from "./like-escape";

describe("escapeLike", () => {
  it("leaves plain text as it is", () => {
    expect(escapeLike("Engineering 2")).toBe("Engineering 2");
    expect(escapeLike("")).toBe("");
  });

  it("escapes the two wildcards", () => {
    expect(escapeLike("100%")).toBe("100\\%");
    expect(escapeLike("a_b")).toBe("a\\_b");
    expect(escapeLike("%_%")).toBe("\\%\\_\\%");
  });

  it("escapes the escape character itself, once", () => {
    expect(escapeLike("a\\b")).toBe("a\\\\b");
    // A typed `\%` is a backslash then a percent, both literal.
    expect(escapeLike("\\%")).toBe("\\\\\\%");
  });
});
