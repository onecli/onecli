import type { Vault } from "@/lib/api/v2-vaults";

/** What New agent session needs of its vault: its name for the person,
 *  its slug for commands and prompts, and whether they manage it. */
export type NewSessionVault = Pick<Vault, "id" | "name" | "slug" | "canManage">;
