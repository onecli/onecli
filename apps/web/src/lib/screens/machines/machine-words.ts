import { V2ApiError } from "@/lib/api/v2-client";
import type { AuthKey, Machine } from "@/lib/api/v2-machines";
import { isExpired, type KeyProblem } from "@/lib/screens/keys/key-words";
import type { SessionListWords } from "@/lib/screens/sessions/session-list";
import { apiHostOf } from "@/lib/screens/sessions/session-token-words";

/**
 * The words and small rules of the Machines screens, kept apart from the
 * components so each can be tested without drawing anything.
 */

export const MACHINE_NAME_MAX = 64;
export const MACHINE_DESCRIPTION_MAX = 200;
export const AUTH_KEY_NAME_MAX = 64;

/** The one line over the Machines tab. */
export const MACHINES_INTRO =
  "A machine holds auth keys and can only start agent sessions on this vault: for a CI job, a server or a sandbox.";

/** The two sections of a machine's page, by their headings. */
export const MACHINE_SECTION_WORDS = {
  authKeys: "Auth keys",
  sessions: "Agent sessions",
} as const;

/** The name of the auth key made with a new machine. */
export const FIRST_AUTH_KEY_NAME = "First key";

/** An auth key made now has no end date: it stops by itself when unused
 *  this long. Said where a key is made. */
export const IDLE_END_WORDS = "Stops after 90 days unused";

/** The same under an "Ends" heading, for a key with no end date. */
export const IDLE_END_CELL = "After 90 days unused";

/** After this long with no use, a machine is called out as unused, and an
 *  auth key with no end date stops (the API's `AUTH_KEY_IDLE_DAYS`). */
export const UNUSED_AFTER_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a machine or a key has gone unused for `UNUSED_AFTER_DAYS`: since
 * its last use, or since it was made when it was never used. A date that
 * cannot be read is not unused.
 */
export const isUnused = (
  machine: Pick<Machine, "lastUsedAt" | "createdAt">,
  now: number,
): boolean => {
  const since = new Date(machine.lastUsedAt ?? machine.createdAt).getTime();
  return !Number.isNaN(since) && now - since >= UNUSED_AFTER_DAYS * DAY_MS;
};

/**
 * Whether an auth key has stopped by time, as the API decides it: at its
 * end date, or with no end date once it has gone unused too long.
 */
export const authKeyStopped = (
  key: Pick<AuthKey, "expiresAt" | "lastUsedAt" | "createdAt">,
  now: number,
): boolean =>
  key.expiresAt === null ? isUnused(key, now) : isExpired(key, now);

/** "1 auth key", "3 auth keys": the ones that still work. */
export const authKeyCountLabel = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "auth key" : "auth keys"}`;

/** "1 active session", "4 active sessions": the ones that are not over,
 *  in the word the sessions list uses. */
export const activeSessionCountLabel = (count: number): string =>
  `${count.toLocaleString()} active ${count === 1 ? "session" : "sessions"}`;

/**
 * Who connected a machine, and with which API key when one did: "Dana
 * Levi", "Dana Levi (left)" once they are no longer a member, "Dana Levi,
 * with the key ci-deploy". Names only. A person whose account is gone has
 * no name: `removed` stands for them.
 */
const whoConnected = (
  { createdBy }: Pick<Machine, "createdBy">,
  removed: string,
): string =>
  `${createdBy.person ?? removed}${createdBy.left && createdBy.person ? " (left)" : ""}${createdBy.keyName ? `, with the key ${createdBy.keyName}` : ""}`;

/** Who connected a machine, under a "Connected by" heading. */
export const connectorLabel = (machine: Pick<Machine, "createdBy">): string =>
  whoConnected(machine, "A removed account");

/** The same in a sentence: "Connected by Dana Levi (left)". */
export const connectedByLabel = (machine: Pick<Machine, "createdBy">): string =>
  `Connected by ${whoConnected(machine, "a removed account")}`;

/**
 * Under "Also revoke the auth keys it made", where an API key is revoked.
 * Revoking an auth key never ends a session: the line says so, or a person
 * who ticks the box believes everything the key made has stopped.
 */
export const revokeAuthKeysLine = (count: number): string => {
  const one = count === 1;
  return `This key made ${authKeyCountLabel(count)} for machines. Left on, ${one ? "it keeps" : "they keep"} starting agent sessions. The agent sessions ${one ? "it" : "they"} already started keep running either way: end those on the machine's page.`;
};

type Counted = Pick<Machine, "liveSessionCount">;

/** What a pause does, for the dialog that asks. */
export const pauseSentence = (machine: Counted): string =>
  machine.liveSessionCount === 0
    ? "Its auth keys are refused until it is turned on again."
    : `Its auth keys are refused, and its ${activeSessionCountLabel(machine.liveSessionCount)} ${machine.liveSessionCount === 1 ? "is" : "are"} paused until it is turned on again.`;

/** What a paused machine's page says under its name. */
export const PAUSED_NOTE =
  "Its auth keys are refused and its agent sessions are paused until it is turned on.";

/**
 * What the list of a machine's agent sessions says of itself. With no
 * agent session on its tab, it says whether anything can start one: not
 * while the machine is paused, and not with no working auth key.
 */
export const machineSessionsWords = ({
  paused,
  authKeyCount,
}: Pick<Machine, "paused" | "authKeyCount">): SessionListWords => ({
  none: (tab) => ({
    title:
      tab === "live" ? "No active agent sessions" : "No agent sessions yet",
    description: `This machine has no agent session ${tab === "live" ? "running" : "yet"}. ${
      paused
        ? "It is paused, so its auth keys start nothing until it is turned on."
        : authKeyCount === 0
          ? "It has no working auth key, so nothing can start one."
          : "Whatever holds one of its auth keys can start one."
    }`,
  }),
  loadFailed: "Could not load this machine's agent sessions",
  noMatch: (tab, q) =>
    `This machine started no ${tab === "live" ? "active agent session" : "agent session"} with “${q}” in its name.`,
});

/** The step that shows a new auth key, in both dialogs that make one. */
export const AUTH_KEY_SHOWN_WORDS = {
  title: "Copy the auth key now",
  description: "This is the only time the auth key is shown.",
} as const;

/** What a delete does, for the dialog that asks. */
export const deleteSentence = (machine: Counted): string => {
  const sessions =
    machine.liveSessionCount === 0
      ? ""
      : `Its ${activeSessionCountLabel(machine.liveSessionCount)} ${machine.liveSessionCount === 1 ? "ends" : "end"}, and its`;
  return `${sessions === "" ? "Its" : sessions} auth keys stop working. This cannot be undone.`;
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
 * What to tell the person when "Create machine" is refused. The sentences
 * are written here, by status, and not copied from the API's message.
 */
export const createMachineProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That name cannot be used. Use 1 to ${MACHINE_NAME_MAX} characters.`,
          true,
        );
      case 403:
        return known(
          "You do not have permission to make a machine in this vault.",
        );
      case 409:
        return known("This vault already has a machine with this name.", true);
    }
  return unknown(
    "Could not make the machine. Nothing changed. Try again.",
    error,
  );
};

/**
 * The first auth key's name is taken on a new machine: an earlier try made
 * it and its answer never arrived, so nobody saw the key. Trying again
 * would be refused the same way every time.
 */
export const isFirstKeyLost = (error: unknown): boolean =>
  error instanceof V2ApiError && error.status === 409;

export const FIRST_KEY_LOST = `An auth key named ${FIRST_AUTH_KEY_NAME} was made, but its answer was lost, so it cannot be shown. Open the machine's page, revoke it and make a new one.`;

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
          "You do not have permission to make an auth key for this machine.",
        );
      case 404:
        return known("This machine is gone. Close this and it will go.");
      case 409:
        return known(
          "This machine already has an auth key with this name.",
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
export const changeMachineProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError)
    switch (error.status) {
      case 400:
      case 422:
        return known(
          `That cannot be used. A name is 1 to ${MACHINE_NAME_MAX} characters, a description at most ${MACHINE_DESCRIPTION_MAX}.`,
          true,
        );
      case 403:
        return known("You do not have permission to change this machine.");
      case 404:
        return known("This machine is no longer here.");
      case 409:
        return known("Another machine already has this name.", true);
    }
  return unknown(
    "Could not change the machine. Nothing changed. Try again.",
    error,
  );
};

/** What to tell the person when "Delete" is refused. */
export const deleteMachineProblem = (error: unknown): KeyProblem => {
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return known("This machine is already gone. Close this and it will go.");
    if (error.status === 403)
      return known("You do not have permission to delete this machine.");
  }
  return unknown(
    "Could not delete the machine. It still works. Try again.",
    error,
  );
};

/** A name's own rule, checked before anything is sent. */
export const machineNameProblem = (raw: string): string | null => {
  const length = raw.trim().length;
  if (length === 0) return "Give it a name.";
  return length > MACHINE_NAME_MAX
    ? `Use at most ${MACHINE_NAME_MAX} characters.`
    : null;
};

/** A description's own rule: it may be empty. */
export const machineDescriptionProblem = (raw: string): string | null =>
  raw.trim().length > MACHINE_DESCRIPTION_MAX
    ? `Use at most ${MACHINE_DESCRIPTION_MAX} characters.`
    : null;
