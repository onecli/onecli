import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BookOpen,
  CircleHelp,
  CreditCard,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  screensNavRows,
  usageNavRow,
} from "@/lib/dashboard/screens-shell/screens-nav";
import {
  dashFor,
  toKeyframe,
  type IconLoop,
  type LoopFrame,
} from "./nav-icon-loop";
import { loopedIcons, navIconLoop } from "./nav-icon-loops";

/**
 * The loops are data, so what makes them right is checkable without a
 * browser: each starts and ends at the resting icon, names parts that exist
 * in the Lucide icon it plays on, and is a well-formed timeline.
 */

/**
 * Every sidebar row, by what it says. The vault's rows and Usage come from
 * the sidebar's own list. The other four are drawn in JSX, so they are
 * named here beside the file that draws each.
 */
const ICONS: readonly (readonly [string, LucideIcon])[] = [
  ...screensNavRows("o1", "v1").map(
    ({ title, icon }) => [title, icon] as const,
  ),
  [usageNavRow("o1").title, usageNavRow("o1").icon],
  // `screens-shell/screens-help-links.tsx`
  ["Docs", BookOpen],
  // `@private/help` and its stand-in, `private-fallback/help.tsx`
  ["Help", CircleHelp],
  // `private/team/org-nav-rows.tsx`: its two rows. The second is the hosted
  // build's, so this public file names it by its icon.
  ["Team", Users],
  ["CreditCard", CreditCard],
];

/**
 * Each icon as Lucide 0.562 draws it: the loops move these nodes by index
 * and are tuned to these shapes. An upgrade that redraws
 * any of them fails here, so the loop is re-checked rather than left
 * animating a stroke that moved.
 */
const DRAWN: Readonly<Record<string, string>> = {
  Team: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><path d="M16 3.128a4 4 0 0 1 0 7.744"></path><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><circle cx="9" cy="7" r="4"></circle>',
  CreditCard:
    '<rect width="20" height="14" x="2" y="5" rx="2"></rect><line x1="2" x2="22" y1="10" y2="10"></line>',
  Overview:
    '<rect width="7" height="7" x="3" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="14" rx="1"></rect><rect width="7" height="7" x="3" y="14" rx="1"></rect>',
  "Agent sessions":
    '<path d="M12 8V4H8"></path><rect width="16" height="12" x="4" y="8" rx="2"></rect><path d="M2 14h2"></path><path d="M20 14h2"></path><path d="M15 13v2"></path><path d="M9 13v2"></path>',
  Usage:
    '<path d="M3 3v16a2 2 0 0 0 2 2h16"></path><path d="M18 17V9"></path><path d="M13 17V5"></path><path d="M8 17v-3"></path>',
  Docs: '<path d="M12 7v14"></path><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"></path>',
  Help: '<circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><path d="M12 17h.01"></path>',
  Services:
    '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"></path><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"></circle>',
  "Secret managers":
    '<circle cx="12" cy="16" r="1"></circle><rect x="3" y="10" width="18" height="12" rx="2"></rect><path d="M7 10V7a5 5 0 0 1 10 0v3"></path>',
  Access:
    '<path d="M16 10h2"></path><path d="M16 14h2"></path><path d="M6.17 15a3 3 0 0 1 5.66 0"></path><circle cx="9" cy="11" r="2"></circle><rect x="2" y="5" width="20" height="14" rx="2"></rect>',
};

/** What Lucide draws inside the icon's `<svg>`. */
const lucideInner = (icon: LucideIcon): string =>
  renderToStaticMarkup(createElement(icon)).replace(
    /^<svg[^>]*>|<\/svg>$/g,
    "",
  );

/** The icon's nodes, in order (their tag names). */
const lucideNodes = (icon: LucideIcon): string[] =>
  [...lucideInner(icon).matchAll(/<([a-z]+)\b/g)].map((m) => m[1] ?? "");

const loopFor = (icon: LucideIcon): IconLoop => {
  const loop = navIconLoop(icon);
  if (!loop) throw new Error("no loop");
  return loop;
};

/** What a part looks like at a frame, with every unset property at rest. */
const lookAt = (frame: LoopFrame) => ({
  translate: frame.translate ?? [0, 0],
  rotate: frame.rotate ?? 0,
  scale: frame.scale ?? 1,
  opacity: frame.opacity,
  draw: frame.draw ?? [0, 1],
});

describe("every sidebar row's icon", () => {
  it("has a row for every loop: none is kept that no row plays", () => {
    expect(new Set(loopedIcons())).toEqual(
      new Set(ICONS.map(([, icon]) => icon)),
    );
  });

  it("has its own loop, distinct from every other", () => {
    for (const [, icon] of ICONS) expect(navIconLoop(icon)).toBeDefined();
    const loops = ICONS.map(([, icon]) => loopFor(icon));
    expect(new Set(loops).size).toBe(loops.length);
  });

  it("runs a Resend-length loop, one to two seconds", () => {
    for (const [, icon] of ICONS) {
      const { duration } = loopFor(icon);
      expect(duration).toBeGreaterThanOrEqual(1000);
      expect(duration).toBeLessThanOrEqual(2000);
    }
  });
});

describe.each(ICONS)("%s's loop", (name, icon) => {
  const loop = loopFor(icon);
  const node = lucideNodes(icon);
  const parts = node.length;

  it("plays on the icon it was drawn for", () => {
    expect(lucideInner(icon)).toBe(DRAWN[name]);
  });

  it("moves only parts the Lucide icon has", () => {
    // A Lucide upgrade that adds or drops a node fails here, not on screen.
    for (const track of loop.tracks) {
      if (track.part === "svg") continue;
      expect(track.part).toBeGreaterThanOrEqual(0);
      expect(track.part).toBeLessThan(parts);
    }
  });

  it("is a well-formed timeline: 0 to 1, never going back", () => {
    for (const track of loop.tracks) {
      const offsets = track.frames.map((f) => f.at);
      expect(offsets[0]).toBe(0);
      expect(offsets.at(-1)).toBe(1);
      for (let i = 1; i < offsets.length; i++) {
        expect(offsets[i]).toBeGreaterThanOrEqual(offsets[i - 1] ?? 0);
      }
    }
  });

  it("starts and ends on the resting icon", () => {
    for (const track of loop.tracks) {
      const first = track.frames[0];
      const last = track.frames.at(-1);
      if (!first || !last) throw new Error("empty track");
      for (const frame of [first, last]) {
        const look = lookAt(frame);
        expect(look.translate).toEqual([0, 0]);
        expect(look.scale).toBe(1);
        expect(look.opacity ?? 1).toBe(1);
        expect(look.draw).toEqual([0, 1]);
        // A turn lands on rest when it is a whole turn.
        expect(Math.abs(look.rotate % 360)).toBeCloseTo(0, 6);
      }
    }
  });

  it("gives the same pose at both ends (nothing jumps on replay)", () => {
    for (const track of loop.tracks) {
      const first = track.frames[0];
      const last = track.frames.at(-1);
      if (!first || !last) throw new Error("empty track");
      const a = lookAt(first);
      const b = lookAt(last);
      expect(b.translate).toEqual(a.translate);
      expect(b.opacity).toBe(a.opacity);
      expect(b.draw).toEqual(a.draw);
    }
  });

  // A shift on the `<svg>` itself would be in CSS pixels, not drawing
  // units: the svg only turns and scales, its parts are what move.
  it("moves the svg only by turning and scaling", () => {
    for (const track of loop.tracks) {
      if (track.part !== "svg") continue;
      for (const frame of track.frames) {
        expect(frame.translate).toBeUndefined();
      }
    }
  });

  // The Web Animations API plays a property only between the frames that
  // set it: a frame that leaves one out does not hold it, and an end that
  // leaves one out plays from the part's own style, so a stroke's dashes
  // would jump instead of drawing.
  it("sets the same properties on every frame of a track", () => {
    const MOVES = ["translate", "rotate", "scale", "opacity", "draw"] as const;
    const moves = (frame: LoopFrame) =>
      MOVES.filter((move) => frame[move] !== undefined);
    for (const track of loop.tracks) {
      const first = track.frames[0];
      if (!first) throw new Error("empty track");
      for (const frame of track.frames) {
        expect(moves(frame)).toEqual(moves(first));
      }
    }
  });
});

describe("dashFor", () => {
  it("shows the whole stroke, running past the tip", () => {
    expect(dashFor([0, 1], 20)).toEqual({
      strokeDasharray: "21 28",
      strokeDashoffset: "0",
    });
  });

  it("shows a stretch from its start", () => {
    expect(dashFor([0.25, 0.75], 20)).toEqual({
      strokeDasharray: "10 28",
      strokeDashoffset: "-5",
    });
  });

  it("parks an empty stroke off the line, so its round cap leaves no dot", () => {
    expect(dashFor([0, 0], 20).strokeDashoffset).toBe("3");
    expect(dashFor([1, 1], 20).strokeDashoffset).toBe("-23");
    expect(dashFor([1, 1], 20).strokeDasharray).toBe("0 28");
  });
});

describe("toKeyframe", () => {
  it("writes each property the frame sets, and only those", () => {
    expect(
      toKeyframe(
        {
          at: 0.5,
          translate: [1, -2],
          rotate: 30,
          scale: 0.5,
          opacity: 0.4,
          ease: "linear",
        },
        0,
      ),
    ).toEqual({
      offset: 0.5,
      translate: "1px -2px",
      rotate: "30deg",
      scale: "0.5",
      opacity: 0.4,
      easing: "linear",
    });
    expect(toKeyframe({ at: 0, scale: 0.9 }, 0)).toEqual({
      offset: 0,
      scale: "0.9",
    });
  });

  it("carries the track's held properties on every frame", () => {
    expect(toKeyframe({ at: 1 }, 0, { transformOrigin: "50% 50%" })).toEqual({
      offset: 1,
      transformOrigin: "50% 50%",
    });
  });
});
