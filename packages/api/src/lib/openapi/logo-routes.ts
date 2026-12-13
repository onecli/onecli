import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { checkLogoImage } from "../../services/logo-store";
import { ServiceError } from "../../services/errors";
import { LOGO_TOO_LARGE, MAX_LOGO_BYTES, RASTER_MIMES } from "../raster-image";
import { readCappedBinaryBody } from "../request-body";

/**
 * What the logo routes share: the organization's (`org-logo.ts`) and a
 * vault's (`vault-logo.ts`) take and serve an image the same way.
 */

const imageSchema = z.string().openapi({ format: "binary" });

/** What an upload may be, and what a read answers. The bytes decide,
 *  never the Content-Type. */
export const logoImageContent = Object.fromEntries(
  RASTER_MIMES.map((type) => [type, { schema: imageSchema }]),
);

/**
 * The uploaded image, read with the 1 MB cap enforced mid-stream and then
 * checked (a raster image by its magic bytes) before any write, so a
 * refusal leaves no audit row.
 */
export const readLogoUpload = async (raw: Request): Promise<Buffer> => {
  const body = await readCappedBinaryBody(raw, MAX_LOGO_BYTES);
  if (!body.ok) {
    const message =
      body.reason === "too_large"
        ? LOGO_TOO_LARGE
        : body.reason === "empty"
          ? "Send the image as the request body."
          : "The upload could not be read.";
    throw new ServiceError("UNPROCESSABLE", message, [
      { field: "body", issue: body.reason, message },
    ]);
  }
  checkLogoImage(body.bytes);
  return body.bytes;
};

/**
 * A stored image, served as an avatar is: the type the upload was checked
 * to be (raster only), plus nosniff and a CSP that runs nothing, so the
 * bytes can never execute on this origin.
 */
export const logoImageResponse = (
  c: Context,
  { bytes, mime }: { bytes: Buffer; mime: string },
) =>
  c.body(new Uint8Array(bytes), 200, {
    "Content-Type": mime,
    "Content-Length": String(bytes.byteLength),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    // A URL's image never changes (the key rotates with it), but a cache
    // cannot be purged after a removal: the TTL bounds how long a removed
    // image can still be served from one.
    "Cache-Control": "public, max-age=3600",
  });
