import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  checkResultOf,
  connectProblem,
  disconnectEffect,
  disconnectProblem,
  entriesProblem,
  keyCount,
  oldReferenceHint,
  pickTooltip,
  problemHint,
  sourceFact,
  standingOf,
} from "./source-words";

const refusal = (status: number, issue?: string) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: issue ? [{ field: "ref", issue, message: "x" }] : [],
    requestId: null,
  });

describe("source words", () => {
  it("counts the keys that read from a secret manager", () => {
    expect(keyCount(0)).toBe("No keys");
    expect(keyCount(1)).toBe("1 key");
    expect(keyCount(4)).toBe("4 keys");
  });

  it("names the keys a disconnect stops, as far as they are known", () => {
    expect(disconnectEffect(0, null)).toBe("No keys use it.");
    expect(disconnectEffect(1, null)).toBe(
      "1 key stops working until you reconnect.",
    );
    expect(disconnectEffect(3, null)).toBe(
      "3 keys stop working until you reconnect.",
    );
    expect(disconnectEffect(1, ["OpenAI"])).toBe(
      "OpenAI stops working until you reconnect.",
    );
    expect(disconnectEffect(2, ["OpenAI", "Stripe"])).toBe(
      "OpenAI and Stripe stop working until you reconnect.",
    );
    expect(disconnectEffect(3, ["OpenAI", "Stripe", "GitHub"])).toBe(
      "OpenAI, Stripe and GitHub stop working until you reconnect.",
    );
    expect(disconnectEffect(60, ["A", "B", "C", "D"])).toBe(
      "A, B, C and 57 more stop working until you reconnect.",
    );
    // A key made since the count was read: the names win.
    expect(disconnectEffect(0, ["OpenAI"])).toBe(
      "OpenAI stops working until you reconnect.",
    );
  });

  it("stands as the live answer says, and names its problem", () => {
    expect(standingOf(undefined, false)).toBe("checking");
    expect(standingOf(undefined, true)).toBe("unchecked");
    expect(standingOf({ connected: true, problem: null }, false)).toBe(
      "connected",
    );
    expect(standingOf({ connected: false, problem: "rejected" }, false)).toBe(
      "rejected",
    );
    expect(standingOf({ connected: false, problem: null }, false)).toBe(
      "unavailable",
    );
  });

  it("says what to do about a problem, and nothing otherwise", () => {
    expect(problemHint("bitwarden", "connected", true)).toBeNull();
    expect(problemHint("onepassword", "unavailable", true)).toBeNull();
    expect(problemHint("bitwarden", "unavailable", true)).toBeNull();
    expect(problemHint("bitwarden", "rejected", true)).toBe(
      "This connection no longer works. Reconnect with an access token.",
    );
    expect(problemHint("onepassword", "rejected", true)).toBe(
      "The token no longer works. Reconnect with a new one.",
    );
  });

  it("tells someone who cannot reconnect whom to ask", () => {
    expect(problemHint("onepassword", "rejected", false)).toBe(
      "The token no longer works. Ask someone who manages this vault to reconnect.",
    );
    expect(problemHint("bitwarden", "rejected", false)).toBe(
      "This connection no longer works. Ask someone who manages this vault to reconnect.",
    );
  });

  it("names every connected secret manager in the tooltip", () => {
    expect(pickTooltip([])).toBe("Use a value from a secret manager");
    expect(pickTooltip(["onepassword"])).toBe("Use a value from 1Password");
    expect(pickTooltip(["onepassword", "bitwarden"])).toBe(
      "Use a value from 1Password or Bitwarden",
    );
  });

  it("says why a level could not be listed, and when to connect again", () => {
    expect(
      entriesProblem("bitwarden", refusal(422, "connection_rejected")),
    ).toBe(
      "Bitwarden no longer accepts this vault's token. Reconnect it in Secret managers.",
    );
    expect(entriesProblem("onepassword", refusal(404))).toBe(
      "Not there anymore. Go back and pick again.",
    );
    expect(entriesProblem("bitwarden", refusal(429))).toBe(
      "Too many requests. Try again in a minute.",
    );
    expect(entriesProblem("bitwarden", refusal(503))).toBe(
      "Could not reach Bitwarden. Try again.",
    );
  });

  it("words a connect failure in fixed sentences only", () => {
    expect(
      connectProblem("bitwarden", refusal(422, "connection_rejected")),
    ).toBe("Bitwarden did not accept this token.");
    expect(
      connectProblem("onepassword", refusal(422, "connection_rejected")),
    ).toBe("1Password did not accept this token.");
    expect(connectProblem("bitwarden", refusal(503))).toBe(
      "Bitwarden did not answer. Try again.",
    );
    expect(connectProblem("onepassword", refusal(503))).toBe(
      "1Password did not answer. Try again.",
    );
    expect(connectProblem("onepassword", refusal(403))).toBe(
      "You cannot change this vault.",
    );
    expect(connectProblem("bitwarden", refusal(422))).toBe(
      "That is not an access token.",
    );
    expect(connectProblem("onepassword", refusal(429))).toBe(
      "Too many requests. Try again in a minute.",
    );
    expect(connectProblem("onepassword", new Error("x"))).toBe(
      "Could not connect 1Password. Try again.",
    );
    // What the API said is never repeated.
    for (const status of [400, 403, 422, 500, 503]) {
      expect(connectProblem("bitwarden", refusal(status))).not.toContain(
        "the API's own words",
      );
    }
  });

  it("words a disconnect failure", () => {
    expect(disconnectProblem("bitwarden", refusal(404))).toBe(
      "You cannot change this vault.",
    );
    expect(disconnectProblem("bitwarden", refusal(503))).toBe(
      "Could not disconnect Bitwarden. Try again.",
    );
  });

  it("reads a refused check as its result", () => {
    expect(checkResultOf(refusal(422, "not_found"))).toBe("not_found");
    expect(checkResultOf(refusal(422, "not_header_safe"))).toBe(
      "not_header_safe",
    );
    expect(checkResultOf(refusal(422, "invalid_ref"))).toBe("invalid_ref");
    expect(checkResultOf(refusal(409, "not_connected"))).toBe("not_connected");
    expect(checkResultOf(refusal(422, "connection_rejected"))).toBe("rejected");
    expect(checkResultOf(refusal(429))).toBe("rate_limited");
    expect(checkResultOf(refusal(503))).toBe("unavailable");
    expect(checkResultOf(new Error("offline"))).toBe("unavailable");
  });

  it("says where a key's value comes from, by its names when it has them", () => {
    expect(
      sourceFact({
        provider: "onepassword",
        ref: "op://a/b/c",
        label: ["Engineering", "OpenAI", "credential"],
      }),
    ).toBe("From 1Password: Engineering / OpenAI / credential");
    expect(
      sourceFact({
        provider: "bitwarden",
        ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
        label: null,
      }),
    ).toBe("From Bitwarden: bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c");
  });

  it("asks for a secret again only when the reference is one no longer read", () => {
    const id = "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c";
    const hint = (provider: string, ref: string) =>
      oldReferenceHint({ provider, ref, label: null });
    expect(hint("bitwarden", `bw://${id}/password`)).toBe(
      "This no longer works with Bitwarden. Replace it and pick a secret again.",
    );
    expect(hint("bitwarden", `bw://${id}`)).toBeNull();
    expect(hint("onepassword", "op://a/b/c")).toBeNull();
    // A provider this build does not know: nothing is known of its rules.
    expect(hint("another-manager", "x")).toBeNull();
  });
});
