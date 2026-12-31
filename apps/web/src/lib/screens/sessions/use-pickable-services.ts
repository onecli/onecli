import {
  useSharedServiceOptions,
  type SharedServiceOptionsAsk,
} from "@private/vault-shared-services";
import type { PickableService } from "./session-service-words";

/**
 * What a session of a vault can be given, for a picker: the vault's own
 * services (`own`, read by the caller) and then the organization's shared
 * services the vault may use. `undefined` until both are read, so the
 * list never grows under a hand. When the shared ones cannot be read the
 * vault's own are listed alone and `sharedFailed` says so. A build with no
 * shared services lists the vault's own. `sharedComplete`: the shared ones
 * were read to their end, none left out.
 */
export const usePickableServices = (
  own: readonly PickableService[] | undefined,
  ask: SharedServiceOptionsAsk,
): {
  services: PickableService[] | undefined;
  sharedFailed: boolean;
  sharedComplete: boolean;
} => {
  const shared = useSharedServiceOptions(ask);
  const services =
    own === undefined
      ? undefined
      : shared.isError
        ? [...own]
        : shared.data === undefined
          ? undefined
          : [...own, ...shared.data];
  return {
    services,
    sharedFailed: shared.isError,
    sharedComplete: !shared.isError && shared.complete,
  };
};
