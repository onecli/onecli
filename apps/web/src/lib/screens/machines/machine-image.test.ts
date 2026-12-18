import { describe, expect, it } from "vitest";
import { MACHINE_IMAGE_SIZE, machineImage } from "./machine-image";

/** The image as the design's own files spell it, to compare with them. */
const svgOf = (seed: string): string => {
  const { background, foreground, rects } = machineImage(seed);
  const body = rects
    .map(
      ({ x, y, width, height }) =>
        `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${foreground}"/>`,
    )
    .join("");
  return `<rect width="${MACHINE_IMAGE_SIZE}" height="${MACHINE_IMAGE_SIZE}" fill="${background}"/>${body}`;
};

describe("machineImage", () => {
  // Two of the design's example files, rectangle for rectangle.
  it("draws the design's own examples", () => {
    expect(svgOf("release-bot")).toBe(
      '<rect width="32" height="32" fill="#ece5cb"/><rect x="16" y="4" width="12" height="4" fill="#0b5530"/><rect x="16" y="8" width="8" height="4" fill="#0b5530"/><rect x="16" y="12" width="4" height="4" fill="#0b5530"/><rect x="12" y="16" width="4" height="4" fill="#0b5530"/><rect x="8" y="20" width="8" height="4" fill="#0b5530"/><rect x="4" y="24" width="12" height="4" fill="#0b5530"/>',
    );
    expect(svgOf("night-run")).toBe(
      '<rect width="32" height="32" fill="#ece5cb"/><rect x="4" y="4" width="12" height="12" fill="#0b5530"/><rect x="16" y="4" width="4" height="4" fill="#0b5530"/><rect x="16" y="8" width="8" height="4" fill="#0b5530"/><rect x="16" y="12" width="12" height="4" fill="#0b5530"/><rect x="16" y="16" width="12" height="4" fill="#0b5530"/><rect x="16" y="20" width="8" height="4" fill="#0b5530"/><rect x="16" y="24" width="4" height="4" fill="#0b5530"/>',
    );
  });

  it("gives the same id the same image, and another id another", () => {
    expect(machineImage("qa-7f3a")).toEqual(machineImage("qa-7f3a"));
    expect(machineImage("qa-7f3a")).not.toEqual(machineImage("qa-7f3b"));
  });

  it("always fills at least two quarters, inside the square's margin", () => {
    for (let n = 0; n < 500; n += 1) {
      const { rects } = machineImage(`mch-${n}`);
      expect(rects.length).toBeGreaterThanOrEqual(2);
      for (const { x, y, width, height } of rects) {
        expect(x).toBeGreaterThanOrEqual(4);
        expect(y).toBeGreaterThanOrEqual(4);
        expect(x + width).toBeLessThanOrEqual(28);
        expect(y + height).toBeLessThanOrEqual(28);
      }
    }
  });
});
