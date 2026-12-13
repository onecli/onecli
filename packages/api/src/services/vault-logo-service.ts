import { db } from "@onecli/db";
import { logoStore } from "./logo-store";

/**
 * A vault's image, drawn in place of its tile's lock or initials. Kept and
 * served as every logo is (`logo-store.ts`), in `vault_logos`. Only those
 * who can see the vault are given its URL (in the vault's own answer).
 */
const store = logoStore({
  collection: "vault-logos",
  upsert: (tx, vaultId, row) =>
    tx.vaultLogo.upsert({
      where: { vaultId },
      create: { vaultId, ...row },
      update: row,
      select: { vaultId: true },
    }),
  deleteMany: (tx, vaultId) => tx.vaultLogo.deleteMany({ where: { vaultId } }),
  findByKey: (vaultId, key) =>
    db.vaultLogo.findFirst({
      where: { vaultId, key },
      select: { data: true, mime: true },
    }),
});

export const vaultLogoUrlOrNull = store.urlOrNull;
export const setVaultLogo = store.set;
export const clearVaultLogo = store.clear;
export const getVaultLogoByKey = store.getByKey;
