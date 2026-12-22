import { describe, expect, it } from "vitest";
import { SERVICE_NEVER_NOTE } from "@/lib/screens/services/service-words";
import { givesNothingLine, pickerLines } from "./session-service-words";

describe("a service's two lines in a picker", () => {
  const GMAIL = { name: "Gmail" };

  it("reads a connected app as its app, over its account", () => {
    expect(
      pickerLines({ kind: "app", name: "ada@example.com" }, GMAIL),
    ).toEqual({ title: "Gmail", detail: "ada@example.com" });
  });

  it("says the app once when the service is named after it", () => {
    expect(pickerLines({ kind: "app", name: " gmail " }, GMAIL)).toEqual({
      title: "Gmail",
      detail: null,
    });
  });

  it("reads an app the catalogue has not given yet as its own name", () => {
    expect(pickerLines({ kind: "app", name: "ada@example.com" }, null)).toEqual(
      { title: "ada@example.com", detail: "Connected app" },
    );
  });

  it.each([
    ["api_key", "API key"],
    ["llm_key", "LLM key"],
  ] as const)("reads a %s as its own name over its kind", (kind, words) => {
    expect(pickerLines({ kind, name: "Test key" }, GMAIL)).toEqual({
      title: "Test key",
      detail: words,
    });
  });
});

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
