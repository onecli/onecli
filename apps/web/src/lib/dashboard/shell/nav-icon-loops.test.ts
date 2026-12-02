import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  Activity,
  Blocks,
  BookOpen,
  Bot,
  Boxes,
  Building2,
  ChartColumn,
  CircleHelp,
  CreditCard,
  Ellipsis,
  FolderOpen,
  KeyRound,
  LayoutGrid,
  ListChecks,
  Lock,
  LogIn,
  Plug,
  Settings,
  Users,
  UsersRound,
  type LucideIcon,
} from "lucide-react";
import {
  dashFor,
  toKeyframe,
  type IconLoop,
  type LoopFrame,
} from "./nav-icon-loop";
import { navIconLoop } from "./nav-icon-loops";

/**
 * The loops are data, so what makes them right is checkable without a
 * browser: each starts and ends at the resting icon, names parts that exist
 * in the Lucide icon it plays on, and is a well-formed timeline.
 */

/** Every icon with a loop, by what its row says. */
const ICONS: readonly (readonly [string, LucideIcon])[] = [
  ["Apps", Plug],
  ["Members", Users],
  ["More", Ellipsis],
  ["Activity", Activity],
  ["Agent settings", Settings],
  ["Workspaces", FolderOpen],
  ["Groups", Boxes],
  ["Plan and usage", CreditCard],
  ["Overview", LayoutGrid],
  ["Vaults", Lock],
  ["Agents", Bot],
  ["Usage", ChartColumn],
  ["Docs", BookOpen],
  ["Help", CircleHelp],
  ["Organization", Building2],
  ["Groups (people)", UsersRound],
  ["Sign-in", LogIn],
  ["Keys", KeyRound],
  ["Settings apps", Blocks],
  ["Rules", ListChecks],
];

/**
 * Each icon as Lucide 0.562 draws it: the loops move these nodes by index
 * and are tuned to these shapes (the plug's foot at y=17, the globe's lens
 * a 4-wide meridian pair, the gear's six teeth). An upgrade that redraws
 * any of them fails here, so the loop is re-checked rather than left
 * animating a stroke that moved.
 */
const DRAWN: Readonly<Record<string, string>> = {
  Apps: '<path d="M12 22v-5"></path><path d="M15 8V2"></path><path d="M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z"></path><path d="M9 8V2"></path>',
  Members:
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"></path><path d="M16 3.128a4 4 0 0 1 0 7.744"></path><path d="M22 21v-2a4 4 0 0 0-3-3.87"></path><circle cx="9" cy="7" r="4"></circle>',
  More: '<circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle>',
  Activity:
    '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"></path>',
  "Agent settings":
    '<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"></path><circle cx="12" cy="12" r="3"></circle>',
  Workspaces:
    '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"></path>',
  Groups:
    '<path d="M2.97 12.92A2 2 0 0 0 2 14.63v3.24a2 2 0 0 0 .97 1.71l3 1.8a2 2 0 0 0 2.06 0L12 19v-5.5l-5-3-4.03 2.42Z"></path><path d="m7 16.5-4.74-2.85"></path><path d="m7 16.5 5-3"></path><path d="M7 16.5v5.17"></path><path d="M12 13.5V19l3.97 2.38a2 2 0 0 0 2.06 0l3-1.8a2 2 0 0 0 .97-1.71v-3.24a2 2 0 0 0-.97-1.71L17 10.5l-5 3Z"></path><path d="m17 16.5-5-3"></path><path d="m17 16.5 4.74-2.85"></path><path d="M17 16.5v5.17"></path><path d="M7.97 4.42A2 2 0 0 0 7 6.13v4.37l5 3 5-3V6.13a2 2 0 0 0-.97-1.71l-3-1.8a2 2 0 0 0-2.06 0l-3 1.8Z"></path><path d="M12 8 7.26 5.15"></path><path d="m12 8 4.74-2.85"></path><path d="M12 13.5V8"></path>',
  "Plan and usage":
    '<rect width="20" height="14" x="2" y="5" rx="2"></rect><line x1="2" x2="22" y1="10" y2="10"></line>',
  Overview:
    '<rect width="7" height="7" x="3" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="3" rx="1"></rect><rect width="7" height="7" x="14" y="14" rx="1"></rect><rect width="7" height="7" x="3" y="14" rx="1"></rect>',
  Vaults:
    '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>',
  Agents:
    '<path d="M12 8V4H8"></path><rect width="16" height="12" x="4" y="8" rx="2"></rect><path d="M2 14h2"></path><path d="M20 14h2"></path><path d="M15 13v2"></path><path d="M9 13v2"></path>',
  Usage:
    '<path d="M3 3v16a2 2 0 0 0 2 2h16"></path><path d="M18 17V9"></path><path d="M13 17V5"></path><path d="M8 17v-3"></path>',
  Docs: '<path d="M12 7v14"></path><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"></path>',
  Help: '<circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><path d="M12 17h.01"></path>',
  Organization:
    '<path d="M10 12h4"></path><path d="M10 8h4"></path><path d="M14 21v-3a2 2 0 0 0-4 0v3"></path><path d="M6 10H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2"></path><path d="M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16"></path>',
  "Groups (people)":
    '<path d="M18 21a8 8 0 0 0-16 0"></path><circle cx="10" cy="8" r="5"></circle><path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3"></path>',
  "Sign-in":
    '<path d="m10 17 5-5-5-5"></path><path d="M15 12H3"></path><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path>',
  Keys: '<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"></path><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"></circle>',
  "Settings apps":
    '<path d="M10 22V7a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a1 1 0 0 0-1-1H2"></path><rect x="14" y="2" width="8" height="8" rx="1"></rect>',
  Rules:
    '<path d="M13 5h8"></path><path d="M13 12h8"></path><path d="M13 19h8"></path><path d="m3 17 2 2 4-4"></path><path d="m3 7 2 2 4-4"></path>',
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
  const parts = node.length + (loop.extras?.length ?? 0);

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
      const isExtra =
        typeof track.part === "number" && track.part >= node.length;
      for (const frame of [first, last]) {
        const look = lookAt(frame);
        if (isExtra) {
          // An extra stroke is hidden at rest, wherever it is.
          expect(look.opacity).toBe(0);
          continue;
        }
        expect(look.translate).toEqual([0, 0]);
        expect(look.scale).toBe(1);
        expect(look.opacity ?? 1).toBe(1);
        expect(look.draw).toEqual([0, 1]);
        // A turn lands on rest when it is a whole multiple of the icon's
        // symmetry (360 for any icon, 60 for the six-toothed gear).
        const step = loop.symmetry ?? 360;
        expect(Math.abs(look.rotate % step)).toBeCloseTo(0, 6);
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
});

describe("the gear", () => {
  it("is the one loop that runs back on leave, as in Resend's sidebar", () => {
    const reversible = ICONS.filter(([, icon]) => loopFor(icon).reversible);
    expect(reversible.map(([name]) => name)).toEqual(["Agent settings"]);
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
