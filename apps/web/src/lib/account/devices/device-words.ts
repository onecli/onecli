import { V2ApiError } from "@/lib/api/v2-client";
import type { Device, DeviceStatus } from "@/lib/api/v2-devices";
import type { KeyProblem } from "@/lib/screens/keys/key-words";

/**
 * The words of the Devices section of `/account`, kept apart from the
 * components so they can be tested without drawing anything.
 */

/** A device's name: what `onecli login` sent, or what its person typed. */
export const DEVICE_NAME_MAX = 64;

export const DEVICES_LINE =
  "Each terminal you signed in with onecli login, in every organization you are in.";

/** Each status, as its badge says it. */
export const DEVICE_STATUS_WORDS: Record<DeviceStatus, string> = {
  signed_in: "Signed in",
  signed_out: "Signed out",
  paused: "Paused",
};

/** "1 active agent session", "3 active agent sessions". */
const activeSessions = (count: number): string =>
  `${count.toLocaleString()} active agent ${count === 1 ? "session" : "sessions"}`;

/** What signing one device out does, for the dialog that asks. */
export const signOutSentence = (
  device: Pick<Device, "liveSessionCount">,
): string => {
  const sessions =
    device.liveSessionCount === 0
      ? "Any agent session it started ends."
      : `Its ${activeSessions(device.liveSessionCount)} ${device.liveSessionCount === 1 ? "ends" : "end"}.`;
  return `Its device key stops working and the device is removed. ${sessions} Run onecli login there to sign in again.`;
};

/** What signing out of every device does. */
export const SIGN_OUT_ALL_SENTENCE =
  "Every device's key stops working, every device is removed, and the agent sessions they started end. Run onecli login on a device to sign in again.";

const known = (message: string, aboutName = false): KeyProblem => ({
  message,
  aboutName,
  requestId: null,
});

const unknown = (message: string, error: unknown): KeyProblem => ({
  message,
  aboutName: false,
  requestId: error instanceof V2ApiError ? error.requestId : null,
});

/** What to tell the person when a rename is refused. */
export const renameDeviceProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That name cannot be used. Use 1 to ${DEVICE_NAME_MAX} characters.`,
          true,
        );
      case 403:
        return known("You do not have permission to rename this device.");
      case 404:
        return known(
          "This device is no longer here. Close this and it will go.",
        );
      case 409:
        return known("Another of your devices already has this name.", true);
    }
  return unknown(
    "Could not rename the device. Nothing changed. Try again.",
    error,
  );
};

/** What to tell the person when a sign-out is refused. */
export const signOutProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return known(
        "This device is already signed out. Close this and it will go.",
      );
    if (error.status === 403)
      return known("You do not have permission to sign this device out.");
  }
  return unknown("Could not sign out. Nothing changed. Try again.", error);
};
