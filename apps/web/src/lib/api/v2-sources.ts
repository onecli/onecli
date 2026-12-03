import type { z } from "zod";
import type { sourceSchema } from "@onecli/api/lib/openapi/sources";
import { v2Page, type V2Page } from "./v2-client";

/**
 * `/v2/vaults/{id}/sources`: the password managers paired with one vault.
 *
 * Read only. Pairing and unpairing go to the gateway, which holds the
 * pairing itself (`gateway-sources.ts`). An answer never carries what was
 * typed to pair: only which manager, its name and when.
 */
export type VaultSource = z.infer<typeof sourceSchema>;

/** The password managers paired with one vault, newest first. */
export const list = (vaultId: string): Promise<V2Page<VaultSource>> =>
  v2Page<VaultSource>(`/vaults/${encodeURIComponent(vaultId)}/sources`);
