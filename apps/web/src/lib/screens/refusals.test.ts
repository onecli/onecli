import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import { isDeadCursor } from "./refusals";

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
