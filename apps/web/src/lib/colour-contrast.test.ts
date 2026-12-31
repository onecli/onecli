import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { COLOR_GROUPS } from "@/app/(dashboard)/design/_components/tokens-data";

/**
 * The colour pairs the v3 screens put text on meet WCAG 2.x AA (4.5:1 for
 * normal text), and what marks a control meets 3:1 (SC 1.4.11). Read
 * straight from the shared stylesheet, so a token change that drops a pair
 * below the line fails here.
 *
 * The Delete button fills with `destructive-fill`, not `destructive`: in
 * `.dark` one red cannot carry both white text on it and red text on the
 * page, so the two pairs below pin both halves.
 */

const css = readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../../../packages/ui/src/styles/globals.css",
  ),
  "utf8",
);

/** The `--name: #rrggbb` declarations of one top-level block. */
const tokens = (selector: string): Map<string, string> => {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`no ${selector} block in globals.css`);
  const body = css.slice(start, css.indexOf("}", start));
  const out = new Map<string, string>();
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6})\s*;/gi)) {
    const [, name, value] = m;
    if (name !== undefined && value !== undefined)
      out.set(name, value.toLowerCase());
  }
  return out;
};

/**
 * `tokens`, plus each token that is another token
 * (`--sidebar: var(--background)`) read as that token's value, so a pair
 * can name the token a component really paints with. One level only: an
 * alias of an alias is not resolved, and a pair that names one fails with
 * "no --name". The gallery check below keeps using `tokens`, because a
 * swatch shows an alias as text.
 */
const painted = (selector: string): Map<string, string> => {
  const out = tokens(selector);
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("}", start));
  for (const m of body.matchAll(
    /--([a-z0-9-]+):\s*var\(--([a-z0-9-]+)\)\s*;/gi,
  )) {
    const [, name, target] = m;
    const value = target === undefined ? undefined : out.get(target);
    if (name !== undefined && value !== undefined) out.set(name, value);
  }
  return out;
};

// WCAG 2.x relative luminance and contrast ratio.
const channel = (c: number): number => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channel(n >> 16) +
    0.7152 * channel((n >> 8) & 255) +
    0.0722 * channel(n & 255)
  );
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

const WHITE = "#ffffff";

/**
 * [what, foreground token or white, background token, minimum ratio].
 * Text needs 4.5:1 (SC 1.4.3, the default). What marks a control, such as
 * a form field's border or a switch's off track, needs 3:1 (SC 1.4.11,
 * non-text contrast).
 */
type Pair =
  | readonly [string, string, string]
  | readonly [string, string, string, number];

const NON_TEXT = 3;

/**
 * What the sidebar component paints, by the class it uses, the same in
 * both modes. The focus ring is a control's mark, so 3:1.
 */
const SIDEBAR_PAIRS: readonly Pair[] = [
  ["sidebar: a nav row", "sidebar-foreground", "sidebar"],
  [
    "sidebar: a hovered or current nav row",
    "sidebar-accent-foreground",
    "sidebar-accent",
  ],
  [
    "sidebar: a nav row's own colour over the hover fill",
    "sidebar-foreground",
    "sidebar-accent",
  ],
  ["sidebar: focus ring on the sidebar", "sidebar-ring", "sidebar", NON_TEXT],
  [
    "sidebar: focus ring on a hovered row",
    "sidebar-ring",
    "sidebar-accent",
    NON_TEXT,
  ],
];

/**
 * What the vault screens paint, the same in both modes:
 * a refusal inside a dialog, the secondary text of a table and a dialog,
 * and the "Delete vault" row of a vault's menu.
 */
const VAULT_SCREEN_PAIRS: readonly Pair[] = [
  ["vaults: error text in a dialog", "destructive", "card"],
  ["vaults: secondary text on a card", "muted-foreground", "card"],
  ["vaults: secondary text on the page", "muted-foreground", "background"],
  ["vaults: the Delete row of a menu", "destructive", "popover"],
  // Focused, the row has the menu's plain fill (`focus:bg-accent`), not the
  // dropdown's own red tint, which fails: 4.39:1 light, 4.21:1 dark.
  ["vaults: the focused Delete row of a menu", "destructive", "accent"],
];

/**
 * What the service screens paint, the same in both modes:
 * the marks of the permission summary and of the selected level, the
 * read-only "From" field of the move dialog and the "Never" mark of a
 * whole service. (A group's heading sits on `muted` at half strength over the
 * card, which is lighter than `muted` itself, the pair pinned here.)
 */
const SERVICE_SCREEN_PAIRS: readonly Pair[] = [
  ["services: an allowed mark", "allow", "allow-wash"],
  ["services: a needs-approval mark", "ask-foreground", "ask-wash"],
  ["services: a never mark", "destructive-foreground", "destructive-wash"],
  ["services: a key tag", "key", "key-wash"],
  ["services: secondary text on a muted field", "muted-foreground", "muted"],
  ["services: an off or not-set mark", "secondary-foreground", "secondary"],
  ["services: a link inside a muted note", "foreground", "muted"],
];

const PAIRS: Record<":root" | ".dark", readonly Pair[]> = {
  ":root": [
    ...SIDEBAR_PAIRS,
    ...VAULT_SCREEN_PAIRS,
    ...SERVICE_SCREEN_PAIRS,
    ["white text on the Delete button", WHITE, "destructive-fill"],
    ["error text on the page", "destructive", "background"],
    ["error text on the canvas", "destructive", "canvas"],
    ["Always allow badge", "allow", "allow-wash"],
    ["key badge", "key", "key-wash"],
    ["faint text on the page", "faint-foreground", "background"],
    // The switch's off track is `bg-input` too, in both modes (answer 12.3 B).
    ["form border and switch off track on the card", "input", "card", NON_TEXT],
    [
      "form border and switch off track on the page",
      "input",
      "background",
      NON_TEXT,
    ],
  ],
  ".dark": [
    ...SIDEBAR_PAIRS,
    ...VAULT_SCREEN_PAIRS,
    ...SERVICE_SCREEN_PAIRS,
    ["white text on the Delete button", WHITE, "destructive-fill"],
    ["error text on the page", "destructive", "background"],
    ["faint text on the page", "faint-foreground", "background"],
    ["form border and switch off track on the card", "input", "card", NON_TEXT],
    [
      "form border and switch off track on the page",
      "input",
      "background",
      NON_TEXT,
    ],
  ],
};

/** `fg` at `alpha` over `bg`, as `bg-x/90` paints it. */
const over = (fg: string, bg: string, alpha: number): string => {
  const f = Number.parseInt(fg.slice(1), 16);
  const b = Number.parseInt(bg.slice(1), 16);
  const mixed = [16, 8, 0].map((s) =>
    Math.round(((f >> s) & 255) * alpha + ((b >> s) & 255) * (1 - alpha)),
  );
  return `#${mixed.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
};

describe("v3 colour contrast (WCAG AA: 4.5:1 text, 3:1 controls)", () => {
  for (const [selector, pairs] of Object.entries(PAIRS)) {
    const block = painted(selector);
    const value = (name: string): string => {
      if (name.startsWith("#")) return name;
      const v = block.get(name);
      if (v === undefined) throw new Error(`no --${name} in ${selector}`);
      return v;
    };
    for (const [what, fg, bg, min = 4.5] of pairs) {
      it(`${selector}: ${what} (${fg} on ${bg}, ${min}:1)`, () => {
        const ratio = contrast(value(fg), value(bg));
        expect(ratio, `${value(fg)} on ${value(bg)}`).toBeGreaterThanOrEqual(
          min,
        );
      });
    }
  }

  it("the maths matches the WCAG reference points", () => {
    expect(contrast("#000000", WHITE)).toBeCloseTo(21, 5);
    expect(contrast(WHITE, WHITE)).toBeCloseTo(1, 5);
    // #767676 on white is the well-known 4.54:1 grey.
    expect(contrast("#767676", WHITE)).toBeCloseTo(4.54, 2);
  });

  // The hovered Delete button (`hover:bg-destructive-fill/90`) on the card
  // and on the page, in both modes. The light fill is a shade darker than
  // `destructive` so this passes there too (answer 12.2 A).
  for (const selector of [":root", ".dark"] as const) {
    for (const surface of ["card", "background"] as const) {
      it(`${selector}: white text on the hovered Delete button over the ${surface}`, () => {
        const block = tokens(selector);
        const fill = block.get("destructive-fill") ?? "";
        const under = block.get(surface) ?? "";
        expect(
          contrast(WHITE, over(fill, under, 0.9)),
          `${fill}/90 on ${under}`,
        ).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  // The switch draws its off track at full `bg-input` (answer 12.3 B, a
  // deliberate shadcn change in CLAUDE.md). Pin the class, so a regenerated
  // switch that brings back the dark `/80` (2.43:1) fails here.
  it("the switch's off track is full bg-input in both modes", () => {
    const source = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../packages/ui/src/components/switch.tsx",
      ),
      "utf8",
    );
    expect(source).toContain("data-[state=unchecked]:bg-input");
    expect(source).not.toMatch(/data-\[state=unchecked\]:bg-input\/\d+/);
  });

  // The sidebar component's names are design tokens, never a colour of
  // their own: a regenerated sidebar that brings the registry's values, or
  // a new hex, fails here.
  it.each([
    ["sidebar", "background"],
    ["sidebar-accent-foreground", "foreground"],
    ["sidebar-border", "border"],
    ["sidebar-ring", "ring"],
  ])("--%s is --%s in both modes", (name, target) => {
    for (const selector of [":root", ".dark"]) {
      const start = css.indexOf(`${selector} {`);
      const body = css.slice(start, css.indexOf("}", start));
      expect(body).toContain(`--${name}: var(--${target});`);
    }
  });

  it("the stylesheet has no sidebar colour the component does not use", () => {
    const named = new Set(
      [...css.matchAll(/--(sidebar[a-z-]*):/g)].map((m) => m[1]),
    );
    expect([...named].sort()).toEqual([
      "sidebar",
      "sidebar-accent",
      "sidebar-accent-foreground",
      "sidebar-border",
      "sidebar-foreground",
      "sidebar-ring",
    ]);
  });

  // The sidebar's words are the page's own text colour, so even the group
  // label the generated file draws at 70% (`text-sidebar-foreground/70`)
  // clears AA on the light sidebar. Pinned, so a lighter token cannot
  // slip in and take the label under 4.5:1 again.
  it("the sidebar's text, and its group label at 70%, pass AA in light", () => {
    const root = painted(":root");
    const fg = root.get("sidebar-foreground") ?? "";
    const bg = root.get("sidebar") ?? "";
    expect(contrast(over(fg, bg, 0.7), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  // The gallery's swatches are a hand-kept copy of the stylesheet: hold them
  // to it, so a nudge in one place cannot leave the other showing the old value.
  it("the gallery swatches show the stylesheet's values", () => {
    const root = tokens(":root");
    const dark = tokens(".dark");
    for (const { tokens: group } of COLOR_GROUPS) {
      for (const t of group) {
        if (root.has(t.name))
          expect(t.light, `light --${t.name}`).toBe(root.get(t.name));
        if (dark.has(t.name))
          expect(t.dark, `dark --${t.name}`).toBe(dark.get(t.name));
      }
    }
  });
});
