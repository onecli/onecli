import { V2ApiError } from "@/lib/api/v2-client";
import { isNotYours } from "@/lib/screens/refusals";

/**
 * Why a start was refused, in words for the dialog. The API's own words
 * where they say what to do (the plan's limit, a field it refused, a
 * server that cannot make a token).
 */
export const startRefusalWords = (error: unknown): string => {
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return "A service you ticked is no longer in this vault, or you can no longer use the vault. Check the list and try again.";
    if (error.status === 409 || error.status === 422 || error.status === 503)
      return error.message;
  }
  if (isNotYours(error)) return "You can no longer use this vault.";
  return "Could not start the session. Try again.";
};

/** Why an auth key was not made, in a few words. */
export const authKeyRefusalWords = (error: unknown): string => {
  if (error instanceof V2ApiError) {
    if (error.status === 403) return "Only a manager of this vault can.";
    if (error.status === 503) return error.message;
  }
  return "Could not create it. Try again.";
};

/** Four random base-36 characters. */
const randomTag = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
    (byte % 36).toString(36),
  ).join("");

/**
 * The name of an auth key the dialog makes: the moment it was made, to
 * the second, and four random letters or digits, so two made in the same
 * second never take one name.
 */
export const authKeyName = (at: Date, tag: string = randomTag()): string =>
  `Key of ${at.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })} ${tag}`;
