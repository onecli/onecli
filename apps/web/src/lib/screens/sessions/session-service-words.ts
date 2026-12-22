import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import {
  KIND_WORDS,
  SERVICE_NEVER_NOTE,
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

/**
 * What a session gets from a service as its permission stands, when that
 * is nothing: said on the row, so nobody gives a session a service and
 * wonders why the agent has none of it. Null: the session gets it.
 */
export const givesNothingLine = (
  summary: Service["permissionSummary"],
): string | null => {
  const { tone } = summaryWords(summary);
  if (tone === "unset")
    return "Nobody set what agents may do with it yet, so a session gets nothing from it.";
  if (tone === "off") return SERVICE_NEVER_NOTE;
  return null;
};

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
