/**
 * The design gallery is a review page, never a product page: it is on in
 * development and wherever the server sets DESIGN_GALLERY=1 (the dev
 * deployment), and off in every other production build.
 */
export const isGalleryEnabled = (): boolean =>
  process.env.NODE_ENV !== "production" || process.env.DESIGN_GALLERY === "1";
