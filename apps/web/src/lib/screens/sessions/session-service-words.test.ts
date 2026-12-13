import { describe, expect, it } from "vitest";
import { SERVICE_NEVER_NOTE } from "@/lib/screens/services/service-words";
import { givesNothingLine } from "./session-service-words";

describe("a service a session would get nothing from", () => {
  it("says nobody set what agents may do with it", () => {
    expect(
      givesNothingLine({ service: null, allow: 0, ask: 0, never: 0 }),
    ).toBe(
      "Nobody set what agents may do with it yet, so a session gets nothing from it.",
    );
  });

  it("says a service set to Never is off, in the service's own words", () => {
    expect(
      givesNothingLine({ service: "never", allow: 0, ask: 0, never: 0 }),
    ).toBe(SERVICE_NEVER_NOTE);
  });

  it("says nothing of a service the session gets", () => {
    expect(
      givesNothingLine({ service: "allow", allow: 0, ask: 0, never: 0 }),
    ).toBeNull();
  });
});
