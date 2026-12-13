/**
 * The raster formats an uploaded picture (an agent's avatar, an
 * organization's or a vault's logo) may be, told apart by their MAGIC BYTES,
 * never by the client's Content-Type.
 *
 * SVG is deliberately not one of them: a stored SVG is a script container,
 * and even served with nosniff the risk buys nothing a small picture needs.
 */
export const RASTER_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type RasterMime = (typeof RASTER_MIMES)[number];

/** The formats, as a person reads them in a refusal. */
export const RASTER_FORMATS = "PNG, JPEG, WebP, or GIF";

/** The most a logo (an organization's, a vault's) may weigh. Plain values,
 *  so the dashboard refuses the same files before it sends them. */
export const MAX_LOGO_BYTES = 1024 * 1024; // 1 MB

/** What a refused logo says about its size. */
export const LOGO_TOO_LARGE = `Use an image of at most ${MAX_LOGO_BYTES / (1024 * 1024)} MB.`;

/** What a refused logo says about its format. */
export const LOGO_NOT_RASTER = `Use a ${RASTER_FORMATS} image.`;

/** The format the bytes are, or null when they are none of the four. */
export const sniffRasterMime = (bytes: Buffer): RasterMime | null => {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
  ) {
    return "image/gif";
  }
  return null;
};
