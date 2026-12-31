import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import { ruleWriteProblem } from "./rule-writes";

const refusal = (
  status: number,
  message = "From the API.",
  details: V2ApiError["details"] = [],
) =>
  new V2ApiError({
    status,
    code: null,
    message,
    details,
    requestId: "req-1",
  });

describe("ruleWriteProblem", () => {
  it("says the rule is gone or out of reach on a 403 or 404, with no request id", () => {
    for (const status of [403, 404])
      expect(ruleWriteProblem(refusal(status), "save")).toEqual({
        message:
          "This rule is gone, or you can no longer change the organization's rules.",
        requestId: null,
      });
  });

  it("names the plan for a 403 that is the plan's", () => {
    const byPlan = refusal(403, undefined, [
      { field: "plan", issue: "plan_required", message: "a-plan" },
    ]);
    expect(ruleWriteProblem(byPlan, "create")).toEqual({
      message:
        "Not saved. This organization's plan does not include what this rule uses.",
      requestId: null,
    });
  });

  it("shows the API's reason on a stale write (409) and a refused rule (422)", () => {
    expect(
      ruleWriteProblem(refusal(409, "The rule changed since."), "save"),
    ).toEqual({ message: "The rule changed since.", requestId: null });
    expect(
      ruleWriteProblem(refusal(422, "That host cannot match."), "create"),
    ).toEqual({ message: "That host cannot match.", requestId: null });
  });

  it("gives a fixed sentence and the request id on a failure it cannot explain", () => {
    expect(ruleWriteProblem(refusal(500), "delete")).toEqual({
      message: "Could not delete the rule. Nothing changed. Try again.",
      requestId: "req-1",
    });
  });

  it("never shows the words of an error that is not the API's", () => {
    expect(ruleWriteProblem(new Error("secret detail"), "switch")).toEqual({
      message: "Could not switch the rule. Nothing changed. Try again.",
      requestId: null,
    });
  });
});
