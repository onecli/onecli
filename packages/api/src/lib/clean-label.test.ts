import { describe, expect, it } from "vitest";
import { cleanLabel } from "./clean-label";

describe("cleanLabel", () => {
  it("reads spaces, control and format characters as one space", () => {
    expect(cleanLabel("  Acme\u0000\u202e  Labs\n", 100)).toBe("Acme Labs");
    expect(cleanLabel("Acme\nLabs", 100)).toBe("Acme Labs");
    // A direction override, a zero-width space and a soft hyphen.
    expect(cleanLabel("Chat\u202eTPG", 100)).toBe("Chat TPG");
    expect(cleanLabel("Chat\u200bGPT\u00ad", 100)).toBe("Chat GPT");
  });

  it("is null when nothing is left", () => {
    expect(cleanLabel("\u200b\u0007", 100)).toBeNull();
    expect(cleanLabel("   ", 100)).toBeNull();
    expect(cleanLabel("", 100)).toBeNull();
  });

  it("cuts to fit, and leaves no space at the cut", () => {
    expect(cleanLabel("a".repeat(300), 100)).toHaveLength(100);
    expect(cleanLabel("abc def", 4)).toBe("abc");
  });
});
