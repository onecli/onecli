import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  BITWARDEN_FIELDS as API_BITWARDEN_FIELDS,
  isValidSourceRef,
} from "@onecli/api/validations/source-ref";
import {
  BITWARDEN_FIELDS,
  bitwardenItemId,
  bitwardenRef,
} from "./bitwarden-ref";
import {
  checkResultOf,
  connectProblem,
  disconnectEffect,
  disconnectProblem,
  keyCount,
  pickTooltip,
  KEEPER_METHOD_WORDS,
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
    expect(
      standingOf({ connected: false, problem: "listener_offline" }, false),
    ).toBe("listener_offline");
    expect(standingOf({ connected: false, problem: null }, false)).toBe(
      "unavailable",
    );
  });

  it("says what to do about a problem, and nothing otherwise", () => {
    expect(problemHint("bitwarden", "connected", true)).toBeNull();
    expect(problemHint("onepassword", "unavailable", true)).toBeNull();
    expect(problemHint("bitwarden", "listener_offline", true)).toEqual([
      "Check that ",
      { code: "aac listen" },
      " is running and approve its requests, or reconnect with a new code. This clears once it answers a request.",
    ]);
    expect(problemHint("bitwarden", "rejected", true)).toEqual([
      "The pairing ended. Reconnect with a new code.",
    ]);
    expect(problemHint("onepassword", "rejected", true)).toEqual([
      "The token no longer works. Reconnect with a new one.",
    ]);
  });

  it("tells someone who cannot reconnect whom to ask", () => {
    expect(problemHint("onepassword", "rejected", false)).toEqual([
      "The token no longer works. Ask someone who manages this vault to reconnect.",
    ]);
    expect(problemHint("bitwarden", "rejected", false)).toEqual([
      "The pairing ended. Ask someone who manages this vault to reconnect.",
    ]);
    expect(problemHint("bitwarden", "listener_offline", false)).toEqual([
      "Ask someone who manages this vault to check that ",
      { code: "aac listen" },
      " is running. This clears once it answers a request.",
    ]);
  });

  it("names every connected secret manager in the tooltip", () => {
    expect(pickTooltip([])).toBe("Use a value from a secret manager");
    expect(pickTooltip(["onepassword"])).toBe("Use a value from 1Password");
    expect(pickTooltip(["onepassword", "bitwarden"])).toBe(
      "Use a value from 1Password or Bitwarden",
    );
  });

  it("words a connect failure in fixed sentences only", () => {
    expect(
      connectProblem("bitwarden", refusal(422, "connection_rejected")),
    ).toBe("Bitwarden did not accept this code.");
    expect(
      connectProblem("onepassword", refusal(422, "connection_rejected")),
    ).toBe("1Password did not accept this token.");
    expect(connectProblem("bitwarden", refusal(503))).toBe(
      "Bitwarden did not answer. Is the listener running?",
    );
    expect(connectProblem("onepassword", refusal(503))).toBe(
      "1Password did not answer. Try again.",
    );
    expect(connectProblem("onepassword", refusal(403))).toBe(
      "You cannot change this vault.",
    );
    expect(connectProblem("bitwarden", refusal(422))).toBe(
      "That is not a pairing code.",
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
        ref: "bw://x/password",
        label: null,
      }),
    ).toBe("From Bitwarden: bw://x/password");
  });
});

describe("a Bitwarden reference", () => {
  it("takes an item id and refuses what is not one", () => {
    expect(bitwardenItemId(" 2f1c-abc ")).toBe("2f1c-abc");
    expect(bitwardenItemId("..")).toBeNull();
    expect(bitwardenItemId("a/b")).toBeNull();
    expect(bitwardenItemId("")).toBeNull();
    expect(bitwardenItemId("a".repeat(129))).toBeNull();
    expect(bitwardenRef("abc", "username")).toBe("bw://abc/username");
  });

  it("holds Bitwarden refs to the API's own fields and rules", () => {
    // One list, not a copy: a field the API adds is offered at once.
    expect(BITWARDEN_FIELDS).toBe(API_BITWARDEN_FIELDS);
    for (const typed of ["2f1c-abc", "a/b", "..", "a b", "x".repeat(128)]) {
      const id = bitwardenItemId(typed);
      expect(id !== null).toBe(
        isValidSourceRef("bitwarden", `bw://${typed}/password`),
      );
    }
  });
});

describe("Keeper Security's words", () => {
  it("offers each way to give the application", () => {
    expect(Object.keys(KEEPER_METHOD_WORDS)).toEqual([
      "one_time_token",
      "base64",
      "json",
    ]);
  });

  it("words a connect failure in fixed sentences only", () => {
    expect(
      connectProblem("keepersecurity", refusal(422, "connection_rejected")),
    ).toBe(
      "Keeper did not accept this. A one-time access token works once and expires.",
    );
    expect(connectProblem("keepersecurity", refusal(422))).toBe(
      "That is not a one-time access token or a configuration.",
    );
    expect(connectProblem("keepersecurity", refusal(503))).toBe(
      "Keeper Security did not answer. Try again.",
    );
  });

  it("says what to do when Keeper refuses the application", () => {
    expect(problemHint("keepersecurity", "rejected", true)).toEqual([
      "Keeper refused the application. Its access may have expired or been revoked. Reconnect with a new one-time access token.",
    ]);
    expect(problemHint("keepersecurity", "rejected", false)).toEqual([
      "Keeper refused the application. Its access may have expired or been revoked. Ask someone who manages this vault to reconnect.",
    ]);
  });
});
