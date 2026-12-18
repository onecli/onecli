import {
  GatewaySourceError,
  type KeeperMethod,
  type SourceFailure,
  type SourceProvider,
  type SourceStatus,
} from "@/lib/api/gateway-sources";
import { dayOf } from "@/lib/screens/services/service-words";

/** Every sentence of the "External sources" panel, in one place. */

export const SOURCE_NAMES: Record<SourceProvider, string> = {
  bitwarden: "Bitwarden",
  onepassword: "1Password",
  keepersecurity: "Keeper Security",
};

export const SOURCE_ICONS: Record<SourceProvider, string> = {
  bitwarden: "/icons/bitwarden.svg",
  onepassword: "/icons/onepassword.svg",
  keepersecurity: "/icons/keeper-security.png",
};

/** The field each password manager is paired with. */
export const SOURCE_FIELDS: Record<
  SourceProvider,
  { label: string; placeholder: string; help: string; guide: string }
> = {
  bitwarden: {
    label: "Pairing code",
    placeholder: "a1b2c3d4..._e5f6a7b8...",
    help: "Paste the whole code that `aac listen --psk` prints.",
    guide: "https://onecli.sh/docs/vaults/bitwarden",
  },
  onepassword: {
    label: "Service account token",
    placeholder: "ops_...",
    help: "Create a service account in 1Password and give it the vaults to use.",
    guide: "https://developer.1password.com/docs/service-accounts/",
  },
  keepersecurity: {
    label: "One-time access token",
    placeholder: "US:...",
    help: "Create a Secrets Manager application in Keeper and share the folders to use with it.",
    guide:
      "https://docs.keeper.io/keeperpam/secrets-manager/integrations/onecli-external-source",
  },
};

/** Keeper's connection methods: the choice, then its field. */
export const KEEPER_METHOD_WORDS: Record<
  KeeperMethod,
  { option: string; label: string; placeholder: string; help: string }
> = {
  one_time_token: {
    option: "One-time access token",
    label: "One-time access token",
    placeholder: "US:...",
    help: "Paste the token Keeper shows when you add a device to the Secrets Manager application. It works once: OneCLI exchanges it for a configuration.",
  },
  base64: {
    option: "Base64 configuration",
    label: "Base64 configuration",
    placeholder: "ewogICJob3N0bmFtZSI6...",
    help: "Paste the configuration Keeper gives as base64 when you add a device to the Secrets Manager application.",
  },
  json: {
    option: "JSON configuration",
    label: "JSON configuration",
    placeholder: '{ "hostname": "...", "clientId": "..." }',
    help: "Paste the configuration Keeper gives as JSON when you add a device to the Secrets Manager application.",
  },
};

/**
 * The panel's first words. How a paired password manager is used is said
 * on its own row (`sourceUse`): the two kinds differ, and the API says
 * which a pairing is.
 */
export const sheetIntro = (vaultName: string): string =>
  `The password managers ${vaultName} can fetch credentials from. They are fetched on demand. Nothing is stored in OneCLI.`;

/**
 * How a paired password manager is used, from the API's `sessionsCanList`.
 * Pairing alone gives no session anything, and the row says what does, so
 * nobody pairs one and wonders why their agent gets nothing from it.
 */
export const sourceUse = (sessionsCanList: boolean): string =>
  sessionsCanList
    ? "An agent session uses it only when it was started with it, or given it after."
    : "A key that points at it works for every agent session that has the key.";

/** How one password manager stands on the vault, as the row shows it. */
export type SourceStanding =
  | "not_connected"
  | "connected"
  | "not_reachable"
  | "paired";

/**
 * The row's standing. `paired` is the API's list. `status` is the
 * gateway's word, or nothing while it is not known: then the row claims
 * only that a pairing is stored.
 */
export const standingOf = (
  paired: boolean,
  status: SourceStatus | undefined,
): SourceStanding => {
  if (!paired) return "not_connected";
  if (!status) return "paired";
  return status.reachable ? "connected" : "not_reachable";
};

export const STANDING_WORDS: Record<
  Exclude<SourceStanding, "not_connected">,
  string
> = {
  connected: "Connected",
  not_reachable: "Not reachable",
  paired: "Paired",
};

/**
 * The gateway's extra detail on a connected source, as sentences: a source
 * that shares nothing, and the last reference an agent could not read.
 */
export const statusNotes = (
  provider: SourceProvider,
  status: SourceStatus | undefined,
): string[] => {
  if (!status) return [];
  const notes: string[] = [];
  if (status.reachable && status.reason === "no_records") {
    notes.push(
      `${SOURCE_NAMES[provider]} shares no records with OneCLI. Share the records your keys point at with its Secrets Manager application.`,
    );
  }
  if (status.resolveError) {
    notes.push(
      `Could not read ${status.resolveError.ref}: ${status.resolveError.message}`,
    );
  }
  return notes;
};

/** "Connected 4 Nov 2026", or "Not connected". */
export const statusLine = (createdAt: string | null): string => {
  if (createdAt === null) return "Not connected";
  const day = dayOf(createdAt);
  return day ? `Connected ${day}` : "Connected";
};

const kindOf = (error: unknown): SourceFailure =>
  error instanceof GatewaySourceError ? error.kind : "failed";

/**
 * What to tell the person when a pairing fails. Fixed sentences only: the
 * gateway's own words are never shown, since they may repeat what was
 * typed.
 */
export const pairProblem = (
  provider: SourceProvider,
  error: unknown,
): string => {
  const name = SOURCE_NAMES[provider];
  const typed =
    provider === "bitwarden"
      ? "pairing code"
      : provider === "keepersecurity"
        ? "token or configuration"
        : "token";
  switch (kindOf(error)) {
    case "rejected":
      return `${name} did not accept this ${typed}. Check it and try again.`;
    case "malformed":
      return provider === "bitwarden"
        ? "This is not a whole pairing code. Paste all of it."
        : provider === "keepersecurity"
          ? "Enter the one-time access token or configuration."
          : "Enter a service account token.";
    case "not_yours":
      return "You cannot change this vault's external sources.";
    case "no_answer":
      return provider === "keepersecurity"
        ? `${name} did not answer. Try again in a moment.`
        : `${name} did not answer. Check that it is running and try again.`;
    case "unreachable":
      return "Could not reach the gateway. Nothing changed. Try again.";
    case "failed":
      return `Could not connect ${name}. Nothing changed. Try again.`;
  }
};

/** What to tell the person when "Disconnect" fails. */
export const unpairProblem = (
  provider: SourceProvider,
  error: unknown,
): string => {
  const name = SOURCE_NAMES[provider];
  switch (kindOf(error)) {
    case "not_yours":
      return "You cannot change this vault's external sources.";
    case "unreachable":
      return "Could not reach the gateway. Nothing changed. Try again.";
    default:
      return `Could not disconnect ${name}. Nothing changed. Try again.`;
  }
};

export const disconnectTitle = (
  provider: SourceProvider,
  vaultName: string,
): string => `Disconnect ${SOURCE_NAMES[provider]} from ${vaultName}?`;

/**
 * What disconnecting does, by how the password manager is used. Not
 * known (its row was not read): the words that are true of both.
 */
export const disconnectEffect = (
  vaultName: string,
  sessionsCanList: boolean | undefined,
): string =>
  sessionsCanList === true
    ? `The agent sessions on ${vaultName} that were given it stop getting credentials from it on their next request.`
    : sessionsCanList === false
      ? `The keys on ${vaultName} that point at it stop working on the next request.`
      : `Agent sessions on ${vaultName} stop getting credentials from it on their next request.`;
