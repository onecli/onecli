import { V2ApiError } from "@/lib/api/v2-client";
import type { Key, KeyPermission } from "@/lib/api/v2-keys";

/**
 * The words and small rules of the API keys screen, kept apart from the
 * components so each can be tested without drawing anything.
 */

export const KEY_NAME_MAX = 64;

/** The choices of "Expires". `none` is a key that does not expire. */
export type KeyExpiryChoice = "30" | "90" | "365" | "none";

export interface KeyExpiryOption {
  value: KeyExpiryChoice;
  label: string;
}

export const KEY_EXPIRY_OPTIONS: readonly KeyExpiryOption[] = [
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "One year" },
  { value: "none", label: "No expiry" },
];

export const DEFAULT_KEY_EXPIRY: KeyExpiryChoice = "90";

export const isKeyExpiryChoice = (value: string): value is KeyExpiryChoice =>
  KEY_EXPIRY_OPTIONS.some((option) => option.value === value);

/** What `POST /v2/keys` takes as `expiresInDays`: null is "no expiry". */
export const expiresInDays = (choice: KeyExpiryChoice): number | null =>
  choice === "none" ? null : Number(choice);

export interface PermissionWords {
  value: KeyPermission;
  label: string;
  /** One line under the checkbox. */
  line: string;
}

export const KEY_PERMISSION_WORDS: readonly PermissionWords[] = [
  {
    value: "manage",
    label: "Manage",
    line: "Everything you can do in OneCLI, except answering an approval.",
  },
  {
    value: "approve",
    label: "Approve",
    line: "Answer an agent's request for approval. Leave off unless a script must.",
  },
];

export const DEFAULT_KEY_PERMISSIONS: readonly KeyPermission[] = ["manage"];

/** Whether a key's time has run out. A date that cannot be read has not. */
export const isExpired = (
  key: Pick<Key, "expiresAt">,
  now: number,
): boolean => {
  if (key.expiresAt === null) return false;
  const at = new Date(key.expiresAt).getTime();
  return !Number.isNaN(at) && at <= now;
};

const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** A day, or `fallback` when there is none or it cannot be read. */
export const dayOrWords = (iso: string | null, fallback: string): string => {
  if (iso === null) return fallback;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? fallback : DAY.format(at);
};

/** How a key came to be, for the one kind the person did not make here. */
export const madeByWords = (key: Pick<Key, "createdVia">): string | null =>
  key.createdVia === "migrated"
    ? "Made before keys had names"
    : key.createdVia === "cli_login"
      ? "Made by onecli login"
      : null;

const hasIssue = (error: unknown, issue: string): boolean =>
  error instanceof V2ApiError &&
  error.details.some((detail) => detail.issue === issue);

/**
 * The API will not make a key until the person confirms it's them. This is
 * the one refusal of "Create key" that is a next step and not an error.
 */
export const needsConfirmation = (error: unknown): boolean =>
  error instanceof V2ApiError &&
  error.status === 403 &&
  hasIssue(error, "reauthentication_required");

export interface KeyProblem {
  message: string;
  /** True when the sentence is about the Name field. */
  aboutName: boolean;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

const known = (message: string, aboutName = false): KeyProblem => ({
  message,
  aboutName,
  requestId: null,
});

/**
 * What to tell the person when "Create key" is refused. The sentences are
 * written here, by status, and not copied from the API's message.
 */
export const createKeyProblem = (error: unknown): KeyProblem => {
  const failed = "Could not create the key. Nothing changed. Try again.";
  if (!(error instanceof V2ApiError))
    return { message: failed, aboutName: false, requestId: null };
  switch (error.status) {
    case 400:
    case 422:
      return known(
        `That name cannot be used. Use 1 to ${KEY_NAME_MAX} characters.`,
        true,
      );
    case 403:
      return known("You do not have permission to make a key here.");
    case 409:
      return known("You already have a key with this name.", true);
    case 503:
      return {
        message:
          "This server is not set up to make keys. Nothing changed. Ask whoever runs it.",
        aboutName: false,
        requestId: error.requestId,
      };
  }
  return { message: failed, aboutName: false, requestId: error.requestId };
};

/** What to tell the person when "Revoke key" is refused. */
export const revokeKeyProblem = (error: unknown): KeyProblem => {
  const failed = "Could not revoke the key. It still works. Try again.";
  if (!(error instanceof V2ApiError))
    return { message: failed, aboutName: false, requestId: null };
  if (error.status === 404)
    return known("This key is already revoked. Close this and it will go.");
  if (error.status === 403)
    return known("You do not have permission to revoke this key.");
  return { message: failed, aboutName: false, requestId: error.requestId };
};

export type ConfirmOutcome =
  /** Shown under the password field: the person can try again. */
  | { kind: "retry"; message: string }
  /** This sign-in has no password to check: sign in again instead. */
  | { kind: "sign-in-again" };

/** What a refused "Confirm it's you" means for the person. */
export const confirmProblem = (error: unknown): ConfirmOutcome => {
  if (error instanceof V2ApiError) {
    if (error.status === 429)
      return {
        kind: "retry",
        message:
          "Too many wrong passwords. Wait a few minutes, then try again.",
      };
    if (error.status === 403 && hasIssue(error, "wrong_password"))
      return { kind: "retry", message: "That password is not right." };
    if (error.status === 403 && hasIssue(error, "reauthentication_required"))
      return { kind: "sign-in-again" };
  }
  return {
    kind: "retry",
    message: "Could not check your password. Try again.",
  };
};
