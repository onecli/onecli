import { getAppPermissionDefinition } from "./index";

/** Every tool id of the provider's catalog. Empty for a provider with none. */
export const catalogToolIds = (provider: string): string[] => {
  const def = getAppPermissionDefinition(provider);
  if (!def) return [];
  return def.groups.flatMap((g) => g.tools.map((t) => t.id));
};

/** Whether the provider's catalog carries the `unlisted: "block"` mark. It
 *  enforces nothing: see `AppPermissionDefinition.unlisted`. */
export const catalogBlocksUnlisted = (provider: string): boolean =>
  getAppPermissionDefinition(provider)?.unlisted === "block";
