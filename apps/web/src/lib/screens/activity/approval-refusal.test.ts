import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import { approvalRefusalWords, COULD_NOT_ANSWER } from "./approval-refusal";

const refusal = (
  status: number,
  code: V2ApiError["code"],
  message: string,
): V2ApiError =>
  new V2ApiError({ status, code, message, details: [], requestId: "req-1" });

/** The two sentences the API sends with `unavailable` (503). */
const HALF_DONE =
  "The permission was changed, but the request is still waiting. Allow it once.";
const NO_GATEWAY = "The gateway did not answer. Try again.";

describe("approvalRefusalWords", () => {
  it("says the permission changed when always allow could not release the call", () => {
    expect(
      approvalRefusalWords(
        refusal(503, "unavailable", HALF_DONE),
        "always_allow",
      ),
    ).toBe(HALF_DONE);
  });

  it.each(["approve", "deny", "always_allow"] as const)(
    "says the gateway did not answer on %s",
    (decision) => {
      expect(
        approvalRefusalWords(refusal(503, "unavailable", NO_GATEWAY), decision),
      ).toBe(NO_GATEWAY);
    },
  );

  it("tells a member who may not always allow to approve once", () => {
    expect(
      approvalRefusalWords(refusal(403, "forbidden", "No."), "always_allow"),
    ).toBe(
      "Only an admin or the owner can always allow. Approve it once instead.",
    );
  });

  it("says always allow is no longer offered on a 422", () => {
    expect(
      approvalRefusalWords(
        refusal(422, "validation_failed", "No."),
        "always_allow",
      ),
    ).toBe(
      "Always allow is not offered for this request any more. Approve it once instead.",
    );
  });

  it("keeps the guess for a request that is gone", () => {
    expect(
      approvalRefusalWords(refusal(404, "not_found", "Gone."), "approve"),
    ).toBe(COULD_NOT_ANSWER);
    expect(approvalRefusalWords(new Error("offline"), "deny")).toBe(
      COULD_NOT_ANSWER,
    );
  });

  it("falls back when an unavailable answer carries no sentence", () => {
    expect(approvalRefusalWords(refusal(503, "unavailable", ""), "deny")).toBe(
      COULD_NOT_ANSWER,
    );
  });
});
