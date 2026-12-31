import type { Service } from "@/lib/api/v2-services";
import type { ConnectPopupOptions } from "@/lib/connect-popup";

/** What the connect window is told to connect a service's app again: which
 *  connection, in which vault, and the key form for one that does not sign
 *  in. */
export const reconnectScope = (
  service: Pick<Service, "id" | "vaultId">,
  signsIn: boolean,
): ConnectPopupOptions => ({
  connectionId: service.id,
  vaultId: service.vaultId,
  ...(signsIn ? {} : { method: "api_key" }),
});
