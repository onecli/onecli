import { describe, expect, it } from "vitest";
import { jwtPayloadOf } from "./jwt-payload";

const tokenOf = (payload: string) =>
  ["e30", Buffer.from(payload).toString("base64url"), "sig"].join(".");

describe("jwtPayloadOf", () => {
  it("reads a payload that is a JSON object", () => {
    expect(jwtPayloadOf(tokenOf('{"email":"ada@example.test"}'))).toEqual({
      email: "ada@example.test",
    });
  });

  it("is null for an array payload", () => {
    expect(jwtPayloadOf(tokenOf('["planted"]'))).toBeNull();
  });

  it("is null for a payload that is not an object", () => {
    expect(jwtPayloadOf(tokenOf("42"))).toBeNull();
    expect(jwtPayloadOf(tokenOf('"planted"'))).toBeNull();
    expect(jwtPayloadOf(tokenOf("null"))).toBeNull();
  });

  it("is null for a malformed token", () => {
    expect(jwtPayloadOf("planted")).toBeNull();
    expect(jwtPayloadOf("a..c")).toBeNull();
    expect(jwtPayloadOf(tokenOf("{not json"))).toBeNull();
  });

  it("is null for a token that is not a string", () => {
    expect(jwtPayloadOf({ email: "ada@example.test" })).toBeNull();
    expect(jwtPayloadOf(42)).toBeNull();
  });
});
