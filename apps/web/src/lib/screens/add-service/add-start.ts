import { readVaultLink } from "@/lib/dashboard/vault-link";
import type { AddServiceStart } from "./add-service-words";

/**
 * What a name asks Add service to open on, read as a short link's `?add=`
 * is: an app's id, or a host. Null for anything else. The name may be a
 * link's or an agent's, so it only ever picks an app from the list or
 * fills the host field. It is never made into an address.
 */
export const addStartOf = (name: string | null): AddServiceStart | null => {
  const ask = readVaultLink({ get: (key) => (key === "add" ? name : null) });
  if (ask.kind === "add_app") return { app: ask.app };
  if (ask.kind === "add_host") return { host: ask.host };
  return null;
};
