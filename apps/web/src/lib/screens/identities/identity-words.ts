import { V2ApiError } from "@/lib/api/v2-client";
import type { Identity } from "@/lib/api/v2-identities";
import {
  KEY_EXPIRY_OPTIONS,
  type KeyExpiryChoice,
  type KeyExpiryOption,
  type KeyProblem,
} from "@/lib/screens/keys/key-words";
import type { SessionListWords } from "@/lib/screens/sessions/session-list";
import { apiHostOf } from "@/lib/screens/sessions/session-token-words";

/**
 * The words and small rules of the Identities screens, kept apart from the
 * components so each can be tested without drawing anything.
 */

export const IDENTITY_NAME_MAX = 64;
export const IDENTITY_DESCRIPTION_MAX = 200;
export const AUTH_KEY_NAME_MAX = 64;

/** The one line under the Identities title. */
export const IDENTITIES_INTRO =
  "An identity holds auth keys and can only start agent sessions on this vault. Make one for a CI job, a server or a sandbox.";

/** The two sections of an identity's page, by their headings. */
export const IDENTITY_SECTION_WORDS = {
  authKeys: "Auth keys",
  sessions: "Agent sessions",
} as const;

/** The name of the auth key made with a new identity. */
export const FIRST_AUTH_KEY_NAME = "First key";

/** The choices of an auth key's "Expires". An auth key always ends. */
export type AuthKeyExpiryChoice = Exclude<KeyExpiryChoice, "none">;

export interface AuthKeyExpiryOption extends KeyExpiryOption {
  value: AuthKeyExpiryChoice;
}

export const AUTH_KEY_EXPIRY_OPTIONS: readonly AuthKeyExpiryOption[] =
  KEY_EXPIRY_OPTIONS.filter(
    (option): option is AuthKeyExpiryOption => option.value !== "none",
  );

export const DEFAULT_AUTH_KEY_EXPIRY: AuthKeyExpiryChoice = "90";

export const isAuthKeyExpiryChoice = (
  value: string,
): value is AuthKeyExpiryChoice =>
  AUTH_KEY_EXPIRY_OPTIONS.some((option) => option.value === value);

/** After this long with no use, an identity is called out as unused. */
export const UNUSED_AFTER_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether an identity has gone unused for `UNUSED_AFTER_DAYS`: since its
 * last use, or since it was made when it was never used. A date that
 * cannot be read is not unused.
 */
export const isUnused = (
  identity: Pick<Identity, "lastUsedAt" | "createdAt">,
  now: number,
): boolean => {
  const since = new Date(identity.lastUsedAt ?? identity.createdAt).getTime();
  return !Number.isNaN(since) && now - since >= UNUSED_AFTER_DAYS * DAY_MS;
};

/** "1 auth key", "3 auth keys": the ones that still work. */
export const authKeyCountLabel = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "auth key" : "auth keys"}`;

/** "1 live session", "4 live sessions": the ones that are not over. */
export const liveSessionCountLabel = (count: number): string =>
  `${count.toLocaleString()} live ${count === 1 ? "session" : "sessions"}`;

/**
 * Who made an identity, and with which API key when one did: "Dana Levi",
 * "Dana Levi, with the key ci-deploy". Names only. A person whose account
 * is gone has no name.
 */
export const madeByLabel = ({
  createdBy,
}: Pick<Identity, "createdBy">): string =>
  `${createdBy.person ?? "A removed account"}${createdBy.keyName ? `, with the key ${createdBy.keyName}` : ""}`;

/**
 * Under "Also revoke the auth keys it made", where an API key is revoked.
 * Revoking an auth key never ends a session: the line says so, or a person
 * who ticks the box believes everything the key made has stopped.
 */
export const revokeAuthKeysLine = (count: number): string => {
  const one = count === 1;
  return `This key made ${authKeyCountLabel(count)} for identities. Left on, ${one ? "it keeps" : "they keep"} starting agent sessions. The agent sessions ${one ? "it" : "they"} already started keep running either way: end those on the identity's page.`;
};

/** What it is called on screen: a computer is not "an identity" to its
 *  person. */
const kindWord = ({ kind }: Pick<Identity, "kind">): string =>
  kind === "computer" ? "computer" : "identity";

type Counted = Pick<Identity, "kind" | "liveSessionCount">;

/** What a pause does, for the dialog that asks. */
export const pauseSentence = (identity: Counted): string =>
  identity.liveSessionCount === 0
    ? "Its auth keys are refused until it is turned on again."
    : `Its auth keys are refused, and its ${liveSessionCountLabel(identity.liveSessionCount)} ${identity.liveSessionCount === 1 ? "is" : "are"} paused until it is turned on again.`;

/** What a paused identity's page says under its name. */
export const PAUSED_NOTE =
  "Its auth keys are refused and its agent sessions are paused until it is turned on.";

/**
 * What the list of an identity's agent sessions says of itself. With no
 * live agent session, it says whether anything can start one: not while
 * the identity is paused, and not with no working auth key.
 */
export const identitySessionsWords = ({
  paused,
  authKeyCount,
}: Pick<Identity, "paused" | "authKeyCount">): SessionListWords => ({
  noneLive: {
    title: "No live agent sessions",
    description: `This identity has no agent session running. ${
      paused
        ? "It is paused, so its auth keys start nothing until it is turned on."
        : authKeyCount === 0
          ? "It has no working auth key, so nothing can start one."
          : "Whatever holds one of its auth keys can start one."
    }`,
  },
  loadFailed: "Could not load this identity's agent sessions",
  noMatch: (state, q) =>
    `This identity started no ${state} agent session with “${q}” in its name.`,
});

/** The step that shows a new auth key, in both dialogs that make one. */
export const AUTH_KEY_SHOWN_WORDS = {
  title: "Copy the auth key now",
  description: "This is the only time the auth key is shown.",
} as const;

/** What a delete does, for the dialog that asks. */
export const deleteSentence = (identity: Counted): string => {
  const sessions =
    identity.liveSessionCount === 0
      ? ""
      : `Its ${liveSessionCountLabel(identity.liveSessionCount)} ${identity.liveSessionCount === 1 ? "ends" : "end"}, and its`;
  const keys = `${sessions === "" ? "Its" : sessions} auth keys stop working.`;
  return identity.kind === "computer"
    ? `${keys} The next onecli login on that computer makes it again.`
    : `${keys} This cannot be undone.`;
};

/** What a person pastes where the job runs, after the key itself. */
export interface AuthKeyLines {
  /** The two variables, exported: the key, and the API it belongs to. */
  variables: string;
  /** The command that starts an agent with them. */
  command: string;
}

/**
 * The two lines for a new auth key. The first names the API beside the
 * key: a key says nothing of where it is from, and the CLI sends one that
 * comes with no API named to the hosted API, so a self-host's key would go
 * to another deployment.
 */
export const authKeyLines = (key: string, apiOrigin: string): AuthKeyLines => ({
  variables: `export ONECLI_API_HOST=${apiHostOf(apiOrigin)} ONECLI_AUTH_KEY=${key}`,
  command: "onecli run -- claude",
});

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

/**
 * What to tell the person when "Create identity" is refused. The sentences
 * are written here, by status, and not copied from the API's message.
 */
export const createIdentityProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That name cannot be used. Use 1 to ${IDENTITY_NAME_MAX} characters.`,
          true,
        );
      case 403:
        return known(
          "You do not have permission to make an identity in this vault.",
        );
      case 409:
        return known(
          "This vault already has an identity with this name.",
          true,
        );
    }
  return unknown(
    "Could not make the identity. Nothing changed. Try again.",
    error,
  );
};

/**
 * The first auth key's name is taken on a new identity: an earlier try
 * made it and its answer never arrived, so nobody saw the key. Trying
 * again would be refused the same way every time.
 */
export const isFirstKeyLost = (error: unknown): boolean =>
  error instanceof V2ApiError && error.status === 409;

export const FIRST_KEY_LOST = `An auth key named ${FIRST_AUTH_KEY_NAME} was made, but its answer was lost, so it cannot be shown. Open the identity's page, revoke it and make a new one.`;

/** What to tell the person when "Create auth key" is refused. */
export const createAuthKeyProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That name cannot be used. Use 1 to ${AUTH_KEY_NAME_MAX} characters.`,
          true,
        );
      case 403:
        return known(
          "You do not have permission to make an auth key for this identity.",
        );
      case 404:
        return known("This identity is gone. Close this and it will go.");
      case 409:
        return known(
          "This identity already has an auth key with this name.",
          true,
        );
      case 503:
        return unknown(
          "This server is not set up to make keys. Nothing changed. Ask whoever runs it.",
          error,
        );
    }
  return unknown(
    "Could not make the auth key. Nothing changed. Try again.",
    error,
  );
};

/** What to tell the person when "Revoke auth key" is refused. */
export const revokeAuthKeyProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return known(
        "This auth key is already revoked. Close this and it will go.",
      );
    if (error.status === 403)
      return known("You do not have permission to revoke this auth key.");
  }
  return unknown(
    "Could not revoke the auth key. It still works. Try again.",
    error,
  );
};

/** What to tell the person when a rename, a description, a pause or a
 *  turn on is refused. */
export const changeIdentityProblem = (
  error: unknown,
  identity: Pick<Identity, "kind">,
): KeyProblem => {
  const what = kindWord(identity);
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That cannot be used. A name is 1 to ${IDENTITY_NAME_MAX} characters, a description at most ${IDENTITY_DESCRIPTION_MAX}.`,
          true,
        );
      case 403:
        return known(`You do not have permission to change this ${what}.`);
      case 404:
        return known(`This ${what} is no longer here.`);
      case 409:
        return known(`Another ${what} already has this name.`, true);
    }
  return unknown(
    `Could not change the ${what}. Nothing changed. Try again.`,
    error,
  );
};

/** What to tell the person when "Delete" or "Remove" is refused. */
export const deleteIdentityProblem = (
  error: unknown,
  identity: Pick<Identity, "kind">,
): KeyProblem => {
  const what = kindWord(identity);
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return known(`This ${what} is already gone. Close this and it will go.`);
    if (error.status === 403)
      return known(`You do not have permission to remove this ${what}.`);
  }
  return unknown(
    `Could not remove the ${what}. It still works. Try again.`,
    error,
  );
};

/** A name's own rule, checked before anything is sent. */
export const identityNameProblem = (raw: string): string | null => {
  const length = raw.trim().length;
  if (length === 0) return "Give it a name.";
  return length > IDENTITY_NAME_MAX
    ? `Use at most ${IDENTITY_NAME_MAX} characters.`
    : null;
};

/** A description's own rule: it may be empty. */
export const identityDescriptionProblem = (raw: string): string | null =>
  raw.trim().length > IDENTITY_DESCRIPTION_MAX
    ? `Use at most ${IDENTITY_DESCRIPTION_MAX} characters.`
    : null;
