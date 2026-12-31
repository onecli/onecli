import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import { failedToShow, isDeadCursor } from "./refusals";

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

describe("isDeadCursor", () => {
  it("is a later page whose cursor the API no longer takes", () => {
    expect(isDeadCursor("c2", refusal(400))).toBe(true);
  });

  it("is never the first page, another refusal, or a failure that is not the API's", () => {
    expect(isDeadCursor(null, refusal(400))).toBe(false);
    expect(isDeadCursor("c2", refusal(404))).toBe(false);
    expect(isDeadCursor("c2", refusal(500))).toBe(false);
    expect(isDeadCursor("c2", new Error("dropped"))).toBe(false);
    expect(isDeadCursor("c2", null)).toBe(false);
  });
});

describe("failedToShow", () => {
  const shown = { rows: 3 };

  it("is a read that never had an answer", () => {
    expect(failedToShow({ data: undefined, error: refusal(500) })).toBe(true);
    expect(failedToShow({ data: undefined, error: new Error("off") })).toBe(
      true,
    );
  });

  it("is never a dropped refresh of what is already shown, or a wait the API asks for", () => {
    for (const error of [new Error("off"), refusal(500), refusal(429)])
      expect(failedToShow({ data: shown, error })).toBe(false);
  });

  it("is what is shown, once the API refuses it", () => {
    for (const status of [401, 403, 404])
      expect(failedToShow({ data: shown, error: refusal(status) })).toBe(true);
  });

  it("is not a read that is on its way, or one that answered", () => {
    expect(failedToShow({ data: undefined, error: null })).toBe(false);
    expect(failedToShow({ data: shown, error: null })).toBe(false);
  });
});
