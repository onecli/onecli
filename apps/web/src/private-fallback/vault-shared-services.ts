// `@private/vault-shared-services` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). This build has no shared services,
// so a vault has nothing shared with it and the section is not drawn.

import type { PickableService } from "@/lib/screens/sessions/session-service-words";

export interface VaultSharedServicesProps {
  vault: { id: string; name: string };
}

export const VaultSharedServices = (props: VaultSharedServicesProps) => {
  void props;
  return null;
};

export interface SharedServiceOptionsAsk {
  vaultId: string | undefined;
  organizationId?: string;
  enabled?: boolean;
  every?: boolean;
}

const NONE: {
  data: PickableService[] | undefined;
  isError: boolean;
  error: unknown;
  complete: boolean;
} = { data: [], isError: false, error: null, complete: true };

/** No shared services in this build: a picker lists the vault's own and
 *  nothing else, never waits, and the list is always whole. */
export const useSharedServiceOptions = (ask: SharedServiceOptionsAsk) => {
  void ask;
  return NONE;
};

/** No shared service has a page in this build. */
export const useCanOpenSharedServices = (orgId: string): boolean => {
  void orgId;
  return false;
};
