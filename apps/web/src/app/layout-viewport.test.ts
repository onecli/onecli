import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Source-as-assertion pin (the layout-injection.test.ts style): a viewport
// that covers the whole screen draws under a phone's notch unless every
// edge pads itself with env(safe-area-inset-*), and none does.
const source = readFileSync(join(__dirname, "layout.tsx"), "utf8");

describe("root layout viewport", () => {
  it("keeps the page inside the screen's safe area", () => {
    expect(source).toContain("export const viewport: Viewport");
    expect(source).not.toContain('viewportFit: "cover"');
  });
});
