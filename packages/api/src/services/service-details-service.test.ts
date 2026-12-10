import { describe, expect, it } from "vitest";
import { MASK, sentAsOf } from "./service-details-service";

const PLANTED = "sk-PLANTED-9f8e7d6c5b4a-do-not-leak";

describe("sentAsOf", () => {
  it("names the header and the scheme of a generic key, the value as dots", () => {
    expect(
      sentAsOf(
        "generic",
        { headerName: "Authorization", valueFormat: "Bearer {value}" },
        null,
      ),
    ).toBe(`Authorization: Bearer ${MASK}`);
    expect(
      sentAsOf(
        "generic",
        { headerName: "x-key", valueFormat: "{value}" },
        null,
      ),
    ).toBe(`x-key: ${MASK}`);
  });

  it("shows dots only when a format holds more than a scheme word", () => {
    for (const valueFormat of [
      PLANTED,
      `${PLANTED} {value}`,
      `Bearer {value} ${PLANTED}`,
      `{value}:${PLANTED}`,
    ]) {
      const line = sentAsOf(
        "generic",
        { headerName: "x-key", valueFormat },
        null,
      );
      expect(line).toBe(`x-key: ${MASK}`);
      expect(line).not.toContain("PLANTED");
    }
  });

  it("names a query parameter, never its format", () => {
    expect(
      sentAsOf(
        "generic",
        { paramName: "api_key", paramFormat: `${PLANTED}{value}` },
        null,
      ),
    ).toBe(`?api_key=${MASK}`);
  });

  it("says a path key goes in the path, never the template", () => {
    expect(
      sentAsOf("generic", { pathTemplate: `/bot${PLANTED}/{value}` }, null),
    ).toBe("In the URL path");
    expect(
      sentAsOf(
        "generic",
        { pathRegex: "^/a", pathReplacement: `/${PLANTED}{value}` },
        null,
      ),
    ).toBe("In the URL path");
  });

  it("follows the gateway for LLM keys", () => {
    expect(sentAsOf("anthropic", null, { authMode: "api-key" })).toBe(
      `x-api-key: ${MASK}`,
    );
    expect(sentAsOf("anthropic", null, { authMode: "oauth" })).toBe(
      `Authorization: Bearer ${MASK}`,
    );
    expect(sentAsOf("openai", null, null)).toBe(
      `Authorization: Bearer ${MASK}`,
    );
  });

  it("is null when nothing says how it is sent (control)", () => {
    expect(sentAsOf("generic", null, null)).toBeNull();
    expect(sentAsOf("something-else", { headerName: "x" }, null)).toBeNull();
  });
});
