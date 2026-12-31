import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { config } from "@/proxy";
import { PREVIEW_IMAGE, siteMetadata } from "./site-metadata";

const APP = "https://app.example.com";
const imageFile = join(__dirname, "../../public", PREVIEW_IMAGE.url);

// A PNG's size sits in its IHDR chunk: width at byte 16, height at byte 20.
const pngSize = (path: string) => {
  const bytes = readFileSync(path);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};

describe("site metadata (link previews)", () => {
  const metadata = siteMetadata(APP);

  it("resolves the preview image on the deployment's own address", () => {
    const base = String(metadata.metadataBase);
    expect(base).toBe(`${APP}/`);
    expect(new URL(PREVIEW_IMAGE.url, base).href).toBe(`${APP}/og.png`);
  });

  it("gives Open Graph and X the same large image", () => {
    expect(metadata.openGraph?.images).toEqual([PREVIEW_IMAGE]);
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      images: [PREVIEW_IMAGE],
    });
  });

  it("leaves the card's words to the page", () => {
    // Next then gives Open Graph and X the page's own title and description.
    for (const card of [metadata.openGraph, metadata.twitter]) {
      expect(card).not.toHaveProperty("title");
      expect(card).not.toHaveProperty("description");
    }
  });

  // A page's own `openGraph` or `twitter` replaces the root's whole, and
  // its card loses the image. A page sets `title` and `description` only.
  it("is the only Open Graph or X metadata in the dashboard", () => {
    const src = join(__dirname, "..");
    const own = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) =>
        /\b(openGraph|twitter)\s*:/.test(readFileSync(join(src, file), "utf8")),
      );
    expect(own).toEqual(["lib/site-metadata.ts"]);
  });

  it("names the size the image file really has", () => {
    expect(pngSize(imageFile)).toEqual({
      width: PREVIEW_IMAGE.width,
      height: PREVIEW_IMAGE.height,
    });
  });

  it("serves the image outside proxy.ts, so a crawler needs no session", () => {
    const [matcher] = config.matcher;
    expect(new RegExp(`^${matcher}$`).test(PREVIEW_IMAGE.url)).toBe(false);
    // The pattern itself still catches a page, so the check above means something.
    expect(new RegExp(`^${matcher}$`).test("/auth/login")).toBe(true);
  });
});
