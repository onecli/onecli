import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  organizationLogo: {
    upsert: vi.fn(),
    deleteMany: vi.fn(),
    findFirst: vi.fn(),
  },
}));
vi.mock("@onecli/db", () => ({ db }));

import {
  clearOrganizationLogo,
  getOrganizationLogoByKey,
  organizationLogoUrlOrNull,
  setOrganizationLogo,
} from "./organization-logo-service";
import { MAX_LOGO_BYTES } from "../lib/raster-image";
import { initSelfUrl } from "../providers/self-url";
import { ServiceError } from "./errors";

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const GIF = Buffer.from("GIF89a\x00\x00");
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBP"),
]);
/** A script container dressed as an image. */
const SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`);

// A valid logo key (32 lowercase hex) that a secret scanner does not read
// as a credential.
const KEY = "ab".repeat(16);

beforeEach(() => {
  vi.clearAllMocks();
  initSelfUrl("https://api.example.com");
  db.organizationLogo.upsert.mockResolvedValue({ organizationId: "o1" });
  db.organizationLogo.deleteMany.mockResolvedValue({ count: 1 });
});

describe("setOrganizationLogo", () => {
  it.each([
    ["png", PNG, "image/png"],
    ["jpeg", JPEG, "image/jpeg"],
    ["gif", GIF, "image/gif"],
    ["webp", WEBP, "image/webp"],
  ])(
    "stores a %s by its bytes, with a new key in its URL",
    async (_name, bytes, mime) => {
      const result = await setOrganizationLogo("o1", bytes);
      const write = db.organizationLogo.upsert.mock.calls[0]?.[0];
      expect(write.where).toEqual({ organizationId: "o1" });
      expect(write.create.mime).toBe(mime);
      expect(write.update.mime).toBe(mime);
      expect(write.update.key).toMatch(/^[a-f0-9]{32}$/);
      expect(write.create.key).toBe(write.update.key);
      // The write never reads the image back.
      expect(write.select).toEqual({ organizationId: true });
      expect(result.logoUrl).toBe(
        `https://api.example.com/v2/organization-logos/o1/${write.update.key}`,
      );
    },
  );

  it("rotates the key on every upload", async () => {
    await setOrganizationLogo("o1", PNG);
    await setOrganizationLogo("o1", PNG);
    const [first, second] = db.organizationLogo.upsert.mock.calls.map(
      (call) => call[0].update.key,
    );
    expect(first).not.toBe(second);
  });

  it("refuses an SVG, and writes nothing", async () => {
    await expect(setOrganizationLogo("o1", SVG)).rejects.toThrow(
      /PNG, JPEG, WebP, or GIF/,
    );
    expect(db.organizationLogo.upsert).not.toHaveBeenCalled();
  });

  it("goes by the bytes, not by any claim: junk is refused", async () => {
    await expect(
      setOrganizationLogo("o1", Buffer.from("not an image")),
    ).rejects.toThrow(ServiceError);
  });

  it("refuses more than 1 MB", async () => {
    const huge = Buffer.concat([PNG, Buffer.alloc(MAX_LOGO_BYTES)]);
    await expect(setOrganizationLogo("o1", huge)).rejects.toThrow(
      /at most 1 MB/,
    );
    expect(db.organizationLogo.upsert).not.toHaveBeenCalled();
  });
});

describe("clearOrganizationLogo", () => {
  it("removes the organization's logo, and only its own", async () => {
    await clearOrganizationLogo("o1");
    expect(db.organizationLogo.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: "o1" },
    });
  });
});

describe("getOrganizationLogoByKey", () => {
  it("reads by the organization AND the key", async () => {
    db.organizationLogo.findFirst.mockResolvedValue({
      data: new Uint8Array(PNG),
      mime: "image/png",
    });
    const logo = await getOrganizationLogoByKey("o1", KEY);
    expect(db.organizationLogo.findFirst).toHaveBeenCalledWith({
      where: { organizationId: "o1", key: KEY },
      select: { data: true, mime: true },
    });
    expect(logo.mime).toBe("image/png");
    expect(logo.bytes.equals(PNG)).toBe(true);
  });

  it("is a 404 for a key of the wrong shape, before any query", async () => {
    for (const key of ["", "short", KEY.toUpperCase(), `${KEY}0`]) {
      await expect(getOrganizationLogoByKey("o1", key)).rejects.toThrow(
        ServiceError,
      );
    }
    expect(db.organizationLogo.findFirst).not.toHaveBeenCalled();
  });

  it("is the same 404 for a key that matches nothing", async () => {
    db.organizationLogo.findFirst.mockResolvedValue(null);
    await expect(getOrganizationLogoByKey("o1", KEY)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("organizationLogoUrlOrNull", () => {
  it("is null without a logo, the URL with one", () => {
    expect(organizationLogoUrlOrNull("o1", null)).toBeNull();
    expect(organizationLogoUrlOrNull("o1", { key: KEY })).toBe(
      `https://api.example.com/v2/organization-logos/o1/${KEY}`,
    );
  });
});
