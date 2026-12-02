import { randomBytes } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getSelfUrl } from "../providers/self-url";
import { RASTER_FORMATS, sniffRasterMime } from "../lib/raster-image";
import type { RasterMime } from "../lib/raster-image";
import { ServiceError } from "./errors";

/**
 * The organization's logo, drawn beside its name. The bytes live in a row of
 * their own (`organization_logos`), so no read of the organization ever loads
 * them, as an agent's avatar does: the api has no writable disk besides
 * Postgres, and one capped image per organization is small.
 *
 * Serving is public, fenced by `key`: an `<img>` sends no credential, so
 * the GET is open to whoever holds the URL, and the URL carries 128 random
 * bits, rotated on every upload. Only the organization's members are given
 * it (in `/v2/me`). The accepted risk is the agent avatar's: the key rides
 * the path, so it can land in a request log, and it never expires on its own.
 * What it protects is a logo, nothing more.
 */

export const MAX_ORG_LOGO_BYTES = 1024 * 1024; // 1 MB

/** What a refused upload says about the size. */
export const ORG_LOGO_TOO_LARGE = `Use an image of at most ${MAX_ORG_LOGO_BYTES / (1024 * 1024)} MB.`;

/** The public URL of a stored logo, on the API's own origin. */
export const organizationLogoUrl = (
  organizationId: string,
  key: string,
): string =>
  `${getSelfUrl().replace(/\/$/, "")}/v2/organization-logos/${encodeURIComponent(organizationId)}/${key}`;

/** The URL when the organization has a logo, null when it has none. */
export const organizationLogoUrlOrNull = (
  organizationId: string,
  logo: { key: string } | null,
): string | null =>
  logo ? organizationLogoUrl(organizationId, logo.key) : null;

/**
 * The format of an upload, or a refusal: at most 1 MB, and a raster image
 * by its bytes (SVG refused). Runs before any write.
 */
export const checkOrganizationLogo = (bytes: Buffer): RasterMime => {
  if (bytes.byteLength > MAX_ORG_LOGO_BYTES) {
    throw new ServiceError("UNPROCESSABLE", ORG_LOGO_TOO_LARGE, [
      { field: "body", issue: "too_large", message: ORG_LOGO_TOO_LARGE },
    ]);
  }
  const mime = sniffRasterMime(bytes);
  if (!mime) {
    const message = `The logo must be a ${RASTER_FORMATS} image.`;
    throw new ServiceError("UNPROCESSABLE", message, [
      { field: "body", issue: "unsupported_format", message },
    ]);
  }
  return mime;
};

/**
 * Stores (or replaces) the organization's logo. The key rotates on every
 * write, so an old URL stops serving the moment a new logo lands.
 */
export const setOrganizationLogo = async (
  organizationId: string,
  bytes: Buffer,
  tx: Prisma.TransactionClient = db,
): Promise<{ logoUrl: string }> => {
  const mime = checkOrganizationLogo(bytes);
  const key = randomBytes(16).toString("hex");
  const data = new Uint8Array(bytes);
  await tx.organizationLogo.upsert({
    where: { organizationId },
    create: { organizationId, data, mime, key },
    update: { data, mime, key },
    // Without a select the write reads the image it just stored back.
    select: { organizationId: true },
  });
  return { logoUrl: organizationLogoUrl(organizationId, key) };
};

/** Removes the logo, if there is one: the initials are drawn again. */
export const clearOrganizationLogo = async (
  organizationId: string,
  tx: Prisma.TransactionClient = db,
): Promise<void> => {
  await tx.organizationLogo.deleteMany({ where: { organizationId } });
};

/**
 * The public read, fenced by the key alone. Both the organization and the
 * key must match. A miss of either is the same hint-free 404.
 */
export const getOrganizationLogoByKey = async (
  organizationId: string,
  key: string,
): Promise<{ bytes: Buffer; mime: string }> => {
  // The key's shape is checked before the query, so an empty or oversized
  // one never reaches the database.
  if (!/^[a-f0-9]{32}$/.test(key)) {
    throw new ServiceError("NOT_FOUND", "Not found.");
  }
  const logo = await db.organizationLogo.findFirst({
    where: { organizationId, key },
    select: { data: true, mime: true },
  });
  if (!logo) throw new ServiceError("NOT_FOUND", "Not found.");
  return { bytes: Buffer.from(logo.data), mime: logo.mime };
};
