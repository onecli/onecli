import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  DEVICE_STATUS_WORDS,
  renameDeviceProblem,
  signOutProblem,
  signOutSentence,
} from "./device-words";

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: [],
    requestId: "req-9",
  });

describe("the words of the Devices section", () => {
  it("names each status", () => {
    expect(DEVICE_STATUS_WORDS).toEqual({
      signed_in: "Signed in",
      signed_out: "Signed out",
      paused: "Paused",
    });
  });

  it("says what a sign-out ends, by how many sessions are active", () => {
    expect(signOutSentence({ liveSessionCount: 0 })).toBe(
      "Its device key stops working and the device is removed. Any agent session it started ends. Run onecli login there to sign in again.",
    );
    expect(signOutSentence({ liveSessionCount: 1 })).toContain(
      "Its 1 active agent session ends.",
    );
    expect(signOutSentence({ liveSessionCount: 3 })).toContain(
      "Its 3 active agent sessions end.",
    );
  });

  it("says why a rename was refused, about the name when it is the name", () => {
    expect(renameDeviceProblem(refusal(409))).toEqual({
      message: "Another of your devices already has this name.",
      aboutName: true,
      requestId: null,
    });
    expect(renameDeviceProblem(refusal(404)).aboutName).toBe(false);
    // An unknown failure keeps its request id, and never the API's words.
    expect(renameDeviceProblem(refusal(500))).toEqual({
      message: "Could not rename the device. Nothing changed. Try again.",
      aboutName: false,
      requestId: "req-9",
    });
  });

  it("says a device gone already is signed out", () => {
    expect(signOutProblem(refusal(404)).message).toBe(
      "This device is already signed out. Close this and it will go.",
    );
    expect(signOutProblem(new Error("offline")).requestId).toBeNull();
  });
});
