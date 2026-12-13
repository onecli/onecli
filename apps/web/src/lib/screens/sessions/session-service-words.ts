import type { Service } from "@/lib/api/v2-services";
import {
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

/** "2 of 6 selected". */
export const selectedLine = (selected: number, total: number): string =>
  `${selected} of ${total} selected`;
