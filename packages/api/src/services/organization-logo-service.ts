import { db } from "@onecli/db";
import { logoStore } from "./logo-store";

/**
 * The organization's logo, drawn beside its name. Kept and served as every
 * logo is (`logo-store.ts`), in `organization_logos`. Only the
 * organization's members are given its URL (in `/v2/me`).
 */
const store = logoStore({
  collection: "organization-logos",
  upsert: (tx, organizationId, row) =>
    tx.organizationLogo.upsert({
      where: { organizationId },
      create: { organizationId, ...row },
      update: row,
      select: { organizationId: true },
    }),
  deleteMany: (tx, organizationId) =>
    tx.organizationLogo.deleteMany({ where: { organizationId } }),
  findByKey: (organizationId, key) =>
    db.organizationLogo.findFirst({
      where: { organizationId, key },
      select: { data: true, mime: true },
    }),
});

export const organizationLogoUrlOrNull = store.urlOrNull;
export const setOrganizationLogo = store.set;
export const clearOrganizationLogo = store.clear;
export const getOrganizationLogoByKey = store.getByKey;
