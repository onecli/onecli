import {
  LOGO_NOT_RASTER,
  LOGO_TOO_LARGE,
  MAX_LOGO_BYTES,
  RASTER_MIMES,
} from "@onecli/api/lib/raster-image";

/** The file picker's `accept`: the formats a logo may be. */
export const LOGO_ACCEPT = RASTER_MIMES.join(",");

/**
 * A logo file the API would refuse, refused here before it is sent, in the
 * API's own words. A file the browser cannot type is left to the API, which
 * reads its bytes.
 */
export const logoFileRefusal = (file: File): string | null => {
  if (file.type && !RASTER_MIMES.some((type) => type === file.type))
    return LOGO_NOT_RASTER;
  if (file.size > MAX_LOGO_BYTES) return LOGO_TOO_LARGE;
  return null;
};
