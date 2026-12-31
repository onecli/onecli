import { useVaultSessions } from "@/hooks/use-agent-sessions";
import { sessionStatusOf, type SessionListPlace } from "./session-words";

/**
 * The page of a vault's sessions list at `place`: the one read the list
 * draws. A screen calls it beside the vault's read with the same place, so
 * the list's first page is asked for at once and asked for only once.
 */
export const useSessionListPage = (
  vaultId: string,
  place: SessionListPlace,
  identityId: string | null = null,
) =>
  useVaultSessions(
    vaultId,
    sessionStatusOf(place.state),
    place.q,
    place.cursor,
    identityId,
  );
