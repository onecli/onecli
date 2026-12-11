import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  SOURCE_BY_KEYS,
  listableSources,
  sourceRefusal,
} from "./session-source-words";

const refusal = (issue: string, message: string) =>
  new V2ApiError({
    status: 422,
    code: "validation_failed",
    message,
    details: [{ field: "sources", issue, message }],
    requestId: null,
  });

describe("the password managers a session can list", () => {
  it("are the ones the API says a session can list, whatever their name", () => {
    const rows = [
      { id: "a", provider: "bitwarden", sessionsCanList: true },
      { id: "b", provider: "onepassword", sessionsCanList: false },
      { id: "c", provider: "one-nobody-knows-yet", sessionsCanList: true },
    ];
    expect(listableSources(rows).map((row) => row.id)).toEqual(["a", "c"]);
  });

  it("the words of one that cannot be listed name no password manager", () => {
    expect(SOURCE_BY_KEYS).toBe(
      "used through keys that point at it, by every agent session that has the key",
    );
  });
});

describe("a refused password manager", () => {
  it("is read by its issue, and answers the API's own sentence", () => {
    expect(
      sourceRefusal(
        refusal(
          "source_not_listable",
          "1Password is used through keys that point at it, so an agent session cannot list it.",
        ),
      ),
    ).toBe(
      "1Password is used through keys that point at it, so an agent session cannot list it.",
    );
  });

  it("is not any other refusal, nor a sentence that only reads like it", () => {
    expect(
      sourceRefusal(refusal("not_found", "source_not_listable")),
    ).toBeNull();
    expect(sourceRefusal(new Error("source_not_listable"))).toBeNull();
    expect(sourceRefusal(null)).toBeNull();
  });
});
