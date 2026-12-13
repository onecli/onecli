import {
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "@/lib/api/gateway-sources";
import { V2ApiError } from "@/lib/api/v2-client";
import type { VaultSource } from "@/lib/api/v2-sources";
import { SOURCE_ICONS, SOURCE_NAMES } from "@/lib/screens/sources/source-words";

/**
 * The words of a password manager's row in a session's picker:
 * "Bitwarden: every login it holds".
 */

const isKnown = (provider: string): provider is SourceProvider =>
  SOURCE_PROVIDERS.some((known) => known === provider);

/** The password manager by its own name, or the API's word for one this
 *  build does not know. */
export const sourceName = (provider: string): string =>
  isKnown(provider) ? SOURCE_NAMES[provider] : provider;

/** Its mark, when this build has one. */
export const sourceIcon = (provider: string): string | null =>
  isKnown(provider) ? SOURCE_ICONS[provider] : null;

/** What a session gets with a password manager: all of it, not a part. */
export const SOURCE_HOLDS = "every login it holds";

/**
 * A password manager a session cannot list (`sessionsCanList` false, the
 * API's word for it): it has no tick. Its row says how it is used, so a
 * person who paired it does not take the pairing for broken.
 */
export const SOURCE_BY_KEYS =
  "used through keys that point at it, by every agent session that has the key";

/** The paired password managers a session can list: the rows with a tick. */
export const listableSources = <T extends Pick<VaultSource, "sessionsCanList">>(
  paired: readonly T[],
): T[] => paired.filter((source) => source.sessionsCanList);

/**
 * The API refused a write because it lists a password manager a session
 * cannot list (`issue: "source_not_listable"` on `sources`): the list on
 * screen was stale. The API's sentence names the password manager, so it
 * is the one shown, at the password managers. Null for any other refusal.
 */
export const sourceRefusal = (error: unknown): string | null =>
  error instanceof V2ApiError &&
  error.details.some((detail) => detail.issue === "source_not_listable")
    ? error.message
    : null;

/** The heading over the password managers in the picker. It says what
 *  Select all does not do, where a person would otherwise assume it. */
export const SOURCES_HEADING = "Password managers";
export const SOURCES_NOT_IN_ALL = "Not ticked by Select all";

/** The paired password managers could not be read: none is listed. */
export const SOURCES_FAILED =
  "Could not load this vault's password managers. None is listed.";
