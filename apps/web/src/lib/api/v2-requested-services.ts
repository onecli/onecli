import type { z } from "zod";
import type { vaultRequestedServicesSchema } from "@onecli/api/lib/openapi/vaults";
import { v2Delete, v2Get } from "./v2-client";

/**
 * `/v2/vaults/{id}/requested-services`: what agents asked for when their
 * sign-up was claimed into a vault, and the vault does not have yet. A
 * name only, an app of the catalogue or a host. Nothing is connected by
 * asking.
 */
type RequestedServices = z.infer<typeof vaultRequestedServicesSchema>;

export type RequestedService = RequestedServices["services"][number];

const url = (vaultId: string) =>
  `/vaults/${encodeURIComponent(vaultId)}/requested-services`;

/** The vault's asked services, newest first. One document, not a page. */
export const list = async (vaultId: string): Promise<RequestedService[]> =>
  (await v2Get<RequestedServices>(url(vaultId))).services;

/** Empties the vault's list. Nothing else changes. */
export const clear = (vaultId: string): Promise<void> => v2Delete(url(vaultId));
