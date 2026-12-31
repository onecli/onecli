import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";
import {
  offeredService,
  type OfferedService,
} from "@/lib/connect/asking-session";
import type { PickableService } from "@/lib/screens/sessions/session-service-words";

/** Where a link's app connect stands, from the reads behind it. */
export type LinkConnectStep =
  | { kind: "wait" }
  /** No such vault for the person, no such app, or a read failed. */
  | { kind: "not_found" }
  /** The app is in the vault already (its own, or shared with it by the
   *  organization), and works: the person may add another account.
   *  `services`: each account that works, the vault's own first. */
  | { kind: "already"; app: App; vault: Vault; services: OfferedService[] }
  /** The app is in the vault and signed in, but turned off: the gateway
   *  does not use it until it is turned on again. */
  | { kind: "off"; app: App; vault: Vault; serviceId: string }
  /** The app is in the vault, signed out (expired, revoked): its account
   *  signs in again. */
  | { kind: "reconnect"; app: App; vault: Vault; serviceId: string }
  /** The organization keeps this app out of the vault. */
  | { kind: "refused"; app: App; vault: Vault }
  /** On to the app's connect window. */
  | { kind: "connect"; app: App; vault: Vault };

export interface LinkConnectReads {
  vault: Vault | undefined;
  /** The catalogue's app the link named: null when it names none. */
  app: App | null;
  /** The link is for one more account, beside any the vault has. */
  another: boolean;
  /** Every app of the vault's own: the whole list, never a first page. */
  services: readonly Service[] | undefined;
  /** The organization's shared services the vault may use: every one. */
  shared: readonly PickableService[] | undefined;
  failed: boolean;
  /** The catalogue has answered, so a null app is no app. */
  appsLoaded: boolean;
}

export const linkConnectStep = ({
  vault,
  app,
  another,
  services,
  shared,
  failed,
  appsLoaded,
}: LinkConnectReads): LinkConnectStep => {
  if (failed || (appsLoaded && app === null)) return { kind: "not_found" };
  if (
    vault === undefined ||
    app === null ||
    services === undefined ||
    shared === undefined
  )
    return { kind: "wait" };
  if (another)
    return app.available
      ? { kind: "connect", app, vault }
      : { kind: "refused", app, vault };
  const inVault = services.filter(
    (service) => service.kind === "app" && service.app === app.id,
  );
  const ready = inVault.filter((service) => service.state === "ready");
  // A shared account the vault's sessions can be given now, and that is
  // signed in, works too. One that must sign in again is the
  // organization's to fix: the person connects an account of the vault's
  // own instead.
  const sharedReady = shared.filter(
    (service) =>
      service.kind === "app" &&
      service.app === app.id &&
      service.state === "ready" &&
      service.shared?.usable !== false,
  );
  const working = [
    ...ready.filter((service) => service.enabled),
    // One that is off is not `usable`, so these are on.
    ...sharedReady.map((service) => ({ ...service, enabled: true })),
  ].map((service) => offeredService(service, app.name));
  if (working.length > 0)
    return { kind: "already", app, vault, services: working };
  const off = ready[0];
  if (off) return { kind: "off", app, vault, serviceId: off.id };
  // The organization's limit does not stop an account it already holds
  // from signing in again.
  const broken = inVault[0];
  if (broken) return { kind: "reconnect", app, vault, serviceId: broken.id };
  if (!app.available) return { kind: "refused", app, vault };
  return { kind: "connect", app, vault };
};
