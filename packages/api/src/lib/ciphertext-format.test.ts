import { randomBytes } from "crypto";
import { describe, expect, it } from "vitest";
import { storedFormat } from "./ciphertext-format";
import { localKeyId, sealLocal } from "./ciphertext-v2";

const b64 = (bytes: number) => randomBytes(bytes).toString("base64");

describe("storedFormat", () => {
  it("names a v2 value and its key id", () => {
    const key = randomBytes(32);
    const keyId = localKeyId(key);
    const stored = sealLocal(key, keyId, "a value", {
      orgId: "org-1",
      table: "secrets",
      rowId: "row-1",
      column: "encrypted_value",
    });
    expect(storedFormat(stored)).toEqual({ format: "v2", keyId });
  });

  it("names the 3-part format from before v2", () => {
    expect(storedFormat([b64(12), b64(16), b64(40)].join(":"))).toEqual({
      format: "v1-local",
    });
  });

  it("names the 4-part format from before v2", () => {
    expect(
      storedFormat([b64(184), b64(12), b64(16), b64(40)].join(":")),
    ).toEqual({ format: "v1-envelope" });
  });

  it.each([
    ["an empty string", ""],
    ["plain text", "not a stored value"],
    ["two parts", `${b64(12)}:${b64(16)}`],
    ["five parts", [b64(8), b64(8), b64(8), b64(8), b64(8)].join(":")],
    ["an empty part", `${b64(12)}::${b64(40)}`],
    ["a part that is not base64", `${b64(12)}:${b64(16)}:not base64!`],
    ["a later version", "v3.l0123abcd.AAAA"],
    ["v2 with a bad key id", "v2.X.AAAA"],
    ["v2 with no body", "v2.l0123abcd."],
    ["v2 with a body that is not base64url", "v2.l0123abcd.a+b/"],
  ])("answers unknown for %s", (_name, stored) => {
    expect(storedFormat(stored)).toEqual({ format: "unknown" });
  });

  it("never answers with any part of an old value", () => {
    const stored = [b64(12), b64(16), b64(40)].join(":");
    const answer = JSON.stringify(storedFormat(stored));
    for (const part of stored.split(":")) {
      expect(answer).not.toContain(part);
    }
  });
});
