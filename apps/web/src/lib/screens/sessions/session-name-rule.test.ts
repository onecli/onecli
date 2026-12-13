import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  SESSION_NAME_MAX,
  isSessionNameTaken,
  sessionNameProblem,
} from "./session-name-rule";

describe("a session's name", () => {
  it("may be empty only where the server names the session", () => {
    expect(sessionNameProblem("   ")).toBe("Give the session a name.");
    expect(sessionNameProblem("   ", { optional: true })).toBeNull();
  });

  it("is at most the API's 64 characters, counted trimmed", () => {
    expect(SESSION_NAME_MAX).toBe(64);
    expect(sessionNameProblem("a".repeat(64))).toBeNull();
    expect(sessionNameProblem(`  ${"a".repeat(64)}  `)).toBeNull();
    expect(sessionNameProblem("a".repeat(65))).toBe(
      "Use at most 64 characters.",
    );
  });

  it.each(["tab\there", "line\nbreak", "bell\u0007", "del\u007f", "c1\u0085"])(
    "refuses a control character (%j)",
    (name) => {
      expect(sessionNameProblem(name)).toBe(
        "Use letters, digits, spaces and punctuation only.",
      );
    },
  );

  it("takes spaces, punctuation and other scripts", () => {
    for (const name of ["release bot #2", "qa-7f3a", "naïve", "测试", "🚀 run"])
      expect(sessionNameProblem(name)).toBeNull();
  });
});

describe("a name the API refused as taken", () => {
  const refusal = (issue: string) =>
    new V2ApiError({
      status: 409,
      code: null,
      // The sentence must not be what is read.
      message: "A live session on this vault already has this name.",
      details: [{ field: "name", issue, message: "" }],
      requestId: null,
    });

  it("is read from the refusal's issue, never from its sentence", () => {
    expect(isSessionNameTaken(refusal("name_taken"))).toBe(true);
    expect(isSessionNameTaken(refusal("too_long"))).toBe(false);
    expect(isSessionNameTaken(new Error("name_taken"))).toBe(false);
  });
});
