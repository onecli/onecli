import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  SESSION_NAME_MAX,
  renameProblem,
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

describe("why a rename failed", () => {
  const refused = (status: number, message = "Refused.") =>
    new V2ApiError({
      status,
      code: null,
      message,
      details: [],
      requestId: "req_1",
    });

  it("explains a refusal it knows, with no request id to quote", () => {
    expect(renameProblem(refused(404))).toEqual({
      message:
        "This session is no longer here, or you can no longer use its vault.",
      requestId: null,
    });
    expect(renameProblem(refused(409))).toEqual({
      message: "This session is over, so its name cannot change.",
      requestId: null,
    });
    expect(renameProblem(refused(422, "Use at most 64 characters."))).toEqual({
      message: "Use at most 64 characters.",
      requestId: null,
    });
  });

  it("gives the request id only for a failure it cannot explain", () => {
    expect(renameProblem(refused(500))).toEqual({
      message: "Could not rename the session. Try again.",
      requestId: "req_1",
    });
    expect(renameProblem(new TypeError("Failed to fetch"))).toEqual({
      message: "Could not rename the session. Try again.",
      requestId: null,
    });
  });
});
