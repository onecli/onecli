import type { NamedAccount } from "@/hooks/use-connect-session";
import type { Service } from "@/lib/api/v2-services";
import {
  givesNothingLine,
  pickerLines,
} from "@/lib/screens/sessions/session-service-words";

/** A service an agent session may be given, as the page offers it. */
export interface OfferedService {
  id: string;
  /** Which account it is, when the name on the page does not say. */
  account: string | null;
  /** Why a session gets nothing from it: it is turned off, or its
   *  permission gives none. Null: the session gets it. */
  nothing: string | null;
}

/** Signing in again does not turn an account on: a person turned it off.
 *  It names the account, as the line above it on the page is of the agent. */
export const TURNED_OFF =
  "This account is turned off in the vault. No agent can use it until it is on again.";

/** `service` as a page that calls it `name` offers it. */
export const offeredService = (
  service: Pick<
    Service,
    "id" | "kind" | "name" | "permissionSummary" | "enabled"
  >,
  name: string,
): OfferedService => ({
  id: service.id,
  // A key is called by its own name, so there is no more to say.
  account:
    service.kind === "app" ? pickerLines(service, { name }).detail : null,
  nothing: service.enabled
    ? givesNothingLine(service.permissionSummary)
    : TURNED_OFF,
});

/** The agent session a connect link named, and what it may be given. */
export interface AskingSession {
  /** The link's, so only a question to the API. */
  id: string;
  /**
   * `services`: ones the API answered with, the one just made or every
   * working account of the app the vault had already. `named`: the account
   * the page's own address names, which the API must vouch for first, and
   * why a session gets nothing from it, when the sign-in said so already.
   * `said`: the page names that account itself, so the offer does not.
   */
  may:
    | { services: readonly OfferedService[] }
    | {
        named: NamedAccount;
        nothing: OfferedService["nothing"];
        said?: boolean;
      };
}
