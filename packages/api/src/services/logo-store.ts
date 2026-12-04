import { randomBytes } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getSelfUrl } from "../providers/self-url";
import {
  LOGO_NOT_RASTER,
  LOGO_TOO_LARGE,
  MAX_LOGO_BYTES,
  sniffRasterMime,
} from "../lib/raster-image";
import type { RasterMime } from "../lib/raster-image";
import { ServiceError } from "./errors";

/**
 * A stored logo: an organization's (`organization-logo-service.ts`) and a
 * vault's (`vault-logo-service.ts`) are kept and served the same way.
 *
 * The bytes live in a row of their own, so no read of the owner ever loads
 * them: the api has no writable disk besides Postgres, and one capped image
 * per owner is small.
 *
 * Serving is public, fenced by a key: an `<img>` sends no credential, so the
 * GET is open to whoever holds the URL, and the URL carries 128 random bits,
 * rotated on every upload. Only those who can see the owner are given it.
 * The accepted risk is the agent avatar's: the key rides the path, so it can
 * land in a request log, and it never expires on its own. What it protects
 * is a logo, nothing more.
 */

/**
 * The format of an upload, or a refusal: at most 1 MB, and a raster image
 * by its bytes (SVG refused). Runs before any write.
 */
export const checkLogoImage = (bytes: Buffer): RasterMime => {
  if (bytes.byteLength > MAX_LOGO_BYTES) {
    throw new ServiceError("UNPROCESSABLE", LOGO_TOO_LARGE, [
      { field: "body", issue: "too_large", message: LOGO_TOO_LARGE },
    ]);
  }
  const mime = sniffRasterMime(bytes);
  if (!mime) {
    throw new ServiceError("UNPROCESSABLE", LOGO_NOT_RASTER, [
      { field: "body", issue: "unsupported_format", message: LOGO_NOT_RASTER },
    ]);
  }
  return mime;
};

/** What a logo row holds besides its owner. */
export interface LogoRow {
  data: Uint8Array<ArrayBuffer>;
  mime: string;
  key: string;
}

/** One owner's logo table, as the store reaches it. */
export interface LogoTable {
  /** Where its logos are read, under `/v2`. */
  collection: "organization-logos" | "vault-logos";
  /** Writes the owner's one row. Selects nothing back: never the image. */
  upsert: (
    tx: Prisma.TransactionClient,
    ownerId: string,
    row: LogoRow,
  ) => Promise<unknown>;
  /** Removes the owner's row, if there is one. */
  deleteMany: (
    tx: Prisma.TransactionClient,
    ownerId: string,
  ) => Promise<unknown>;
  /** The owner's row, only when its key matches. */
  findByKey: (
    ownerId: string,
    key: string,
  ) => Promise<{ data: Uint8Array; mime: string } | null>;
}

/** The hint-free miss of a read: a wrong owner, key or shape alike. */
const notFound = () => new ServiceError("NOT_FOUND", "Not found.");

/** The reads and writes of one owner's logo. */
export const logoStore = (table: LogoTable) => {
  /** The public URL of a stored logo, on the API's own origin. */
  const url = (ownerId: string, key: string): string =>
    `${getSelfUrl().replace(/\/$/, "")}/v2/${table.collection}/${encodeURIComponent(ownerId)}/${key}`;

  return {
    /** The URL when the owner has a logo, null when it has none. */
    urlOrNull: (ownerId: string, logo: { key: string } | null) =>
      logo ? url(ownerId, logo.key) : null,

    /**
     * Stores (or replaces) the logo. The key rotates on every write, so an
     * old URL stops serving the moment a new logo lands. The caller checked
     * that the person may change the owner.
     */
    set: async (
      ownerId: string,
      bytes: Buffer,
      tx: Prisma.TransactionClient = db,
    ): Promise<{ logoUrl: string }> => {
      const mime = checkLogoImage(bytes);
      const key = randomBytes(16).toString("hex");
      await table.upsert(tx, ownerId, {
        data: new Uint8Array(bytes),
        mime,
        key,
      });
      return { logoUrl: url(ownerId, key) };
    },

    /** Removes the logo, if there is one: the owner's tile is drawn again. */
    clear: async (
      ownerId: string,
      tx: Prisma.TransactionClient = db,
    ): Promise<void> => {
      await table.deleteMany(tx, ownerId);
    },

    /**
     * The public read, fenced by the key alone. Both the owner and the key
     * must match.
     */
    getByKey: async (
      ownerId: string,
      key: string,
    ): Promise<{ bytes: Buffer; mime: string }> => {
      // The key's shape is checked before the query, so an empty or
      // oversized one never reaches the database.
      if (!/^[a-f0-9]{32}$/.test(key)) throw notFound();
      const logo = await table.findByKey(ownerId, key);
      if (!logo) throw notFound();
      return { bytes: Buffer.from(logo.data), mime: logo.mime };
    },
  };
};
