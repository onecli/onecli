import type { App } from "@/lib/api/v2-apps";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import {
  KIND_WORDS,
  SERVICE_NEVER_NOTE,
  nothingGranted,
  summaryWords,
} from "@/lib/screens/services/service-words";

/** What the picker needs of a service: what its row says. */
export type PickableService = Pick<
  Service,
  "id" | "kind" | "app" | "name" | "state" | "permissionSummary"
> & {
  /**
   * Set on one of the organization's shared services, which the vault may
   * use beside its own. `usable` false: a session cannot be given it now
   * (the API answers 404 for its id), so it cannot be ticked.
   */
  shared?: { usable: boolean };
};

/** Why a service could not be added to a session that is running. */
export const addToSessionProblem = (error: unknown): string => {
  if (error instanceof V2ApiError && error.status === 409)
    return "This session is over, so nothing can be added to it.";
  if (error instanceof V2ApiError && error.status === 404)
    return "That service is no longer in this vault, or the session is gone.";
  return "Could not add the service. Try again.";
};

/** A service the picker can tick: the vault's own, or a shared one that a
 *  session can be given now. */
export const canBePicked = (service: PickableService): boolean =>
  service.shared?.usable !== false;

/**
 * Why a shared service cannot be given to a session now. An app that is
 * not connected says so. Anything else is turned off by an admin: the
 * row does not say which admin, and neither does the API.
 */
export const notUsableLine = (
  service: Pick<PickableService, "kind" | "state">,
): string =>
  service.kind === "app" && service.state !== "ready"
    ? "Not connected now. An admin connects it again in Settings, and then a session can use it."
    : "Turned off by an admin. No agent session can use it now.";

/** Said of a connection the app gave no permission at all. */
export const NOTHING_GRANTED_LINE =
  "The app gave this connection no permissions, so a session gets nothing from it.";

/**
 * What a session gets from a service as its permission stands, and as what
 * the app gave the connection, when that is nothing: said on the row, so
 * nobody gives a session a service and wonders why the agent has none of
 * it. Null: the session gets it.
 */
export const givesNothingLine = (
  summary: Service["permissionSummary"],
): string | null => {
  if (nothingGranted(summary)) return NOTHING_GRANTED_LINE;
  const { tone } = summaryWords(summary);
  if (tone === "unset")
    return "Nobody set what agents may do with it yet, so a session gets nothing from it.";
  if (tone === "off") return SERVICE_NEVER_NOTE;
  return null;
};

/** The link after `givesNothingLine`, to the service's permissions. A level
 *  set there cannot add what the app did not give. */
export const givesNothingLink = (
  summary: Service["permissionSummary"],
): string =>
  nothingGranted(summary) ? "See what is missing" : "Set its permission";

/**
 * A service's two words in a picker: what a person picks it by, then which
 * one it is, greyed beside it. A connected app reads as its app ("Gmail")
 * then its account ("ada@example.com"), since a person gives an agent
 * Gmail, not an address. A key reads as its own name then its kind. Until
 * the catalogue is read, an app reads as its own name then "Connected app".
 */
export const pickerLines = (
  service: Pick<PickableService, "kind" | "name">,
  app: Pick<App, "name"> | null,
): { title: string; detail: string | null } => {
  if (service.kind !== "app" || app === null)
    return { title: service.name, detail: KIND_WORDS[service.kind] };
  const same =
    service.name.trim().toLowerCase() === app.name.trim().toLowerCase();
  return { title: app.name, detail: same ? null : service.name };
};

/** How many rows the picker lists before it offers a search. */
export const PICKER_SEARCH_FROM = 9;
