import {
  Activity,
  BookOpen,
  Bot,
  ChartColumn,
  CircleHelp,
  CreditCard,
  IdCard,
  KeyRound,
  LayoutGrid,
  Users,
  type LucideIcon,
} from "lucide-react";
import type {
  IconLoop,
  IconPoint,
  LoopFrame,
  LoopTrack,
} from "./nav-icon-loop";

/**
 * Each sidebar row's hover loop, one per icon, after Resend's sidebar: every
 * icon does its own thing, and every loop starts and ends at the resting
 * icon. Authored in frames at 30fps, the rate of Resend's Lottie loops, so
 * the timings read as frame numbers. Part indices are the icon's Lucide
 * nodes in order (lucide-react 0.562);
 * `nav-icon-loops.test.ts` pins them, so an icon redrawn by a Lucide
 * upgrade fails a test instead of animating the wrong stroke.
 */

/** The curves. The first five are read off Resend's own keyframes; the
 *  rest are ours, in the same family. */
const EASE = {
  /** A squash going in: slow to leave, slow to land. */
  squashIn: "cubic-bezier(0.67, 0, 0.67, 1)",
  /** The squash settling back: a long, soft landing. */
  settle: "cubic-bezier(0.17, 0, 0.5, 1)",
  /** A half turn. */
  turn: "cubic-bezier(0.67, 0, 0.32, 1)",
  inOut: "cubic-bezier(0.45, 0, 0.55, 1)",
  out: "cubic-bezier(0.22, 1, 0.36, 1)",
  in: "cubic-bezier(0.55, 0, 1, 0.45)",
  /** A pop with a little overshoot. */
  pop: "cubic-bezier(0.34, 1.56, 0.64, 1)",
  /** A push: gathers, then drives through. */
  thrust: "cubic-bezier(0.5, 0, 0.2, 1)",
};

const FPS = 30;

/** A loop `frames` long: its duration, and frame number to progress. */
const timeline = (frames: number) => ({
  duration: Math.round((frames / FPS) * 1000),
  at: (frame: number) => Math.round((frame / frames) * 1e4) / 1e4,
});

/** The whole icon dipping and settling back from `origin`: down by frame
 *  `down`, back by `back`, starting at frame `from`. */
const squash = (
  at: (frame: number) => number,
  [down, back]: readonly [number, number],
  depth: number,
  origin?: readonly [number, number],
  from = 0,
): LoopTrack => ({
  part: "svg",
  ...(origin && { origin }),
  frames: [
    ...(from > 0 ? [{ at: 0, scale: 1 }] : []),
    { at: at(from), scale: 1, ease: EASE.squashIn },
    { at: at(down), scale: depth, ease: EASE.settle },
    { at: at(back), scale: 1 },
    { at: 1, scale: 1 },
  ],
});

/** Contacts / Members: a squash; the person behind slips out and back in from the
 *  other side while the one in front nods. */
const contacts = (() => {
  const { duration, at } = timeline(48);
  const behind = (part: number): LoopTrack => ({
    part,
    frames: [
      { at: 0, translate: [0, 0], opacity: 1 },
      { at: at(3), translate: [0, 0], opacity: 1, ease: EASE.in },
      { at: at(13), translate: [-3, 0], opacity: 0 },
      { at: at(13), translate: [3, 0], opacity: 0, ease: EASE.out },
      { at: at(32), translate: [0, 0], opacity: 1 },
      { at: 1, translate: [0, 0], opacity: 1 },
    ],
  });
  return {
    duration,
    tracks: [
      squash(at, [12, 30], 0.9, [12, 22]),
      behind(1),
      behind(2),
      {
        part: 3,
        frames: [
          { at: 0, translate: [0, 0] },
          { at: at(8), translate: [0, 0], ease: EASE.out },
          { at: at(16), translate: [0, -1.4], ease: EASE.inOut },
          { at: at(28), translate: [0, 0] },
          { at: 1, translate: [0, 0] },
        ],
      },
    ],
  } satisfies IconLoop;
})();

/**
 * Activity: a monitor's sweep. The trace wipes away from the left at an
 * even pace (an ease-in would race through the tall spike and read as a
 * snap), then redraws from the left after a beat. Lucide draws the line
 * from the right, so the wipe moves the dash's far end and the redraw its
 * start; the last stub fades rather than popping its round cap.
 */
const activity = (() => {
  const { duration, at } = timeline(42);
  return {
    duration,
    tracks: [
      {
        part: 0,
        frames: [
          { at: 0, draw: [0, 1], opacity: 1 },
          { at: at(2), draw: [0, 1], opacity: 1, ease: EASE.inOut },
          { at: at(13), draw: [0, 0.06], opacity: 1, ease: "linear" },
          { at: at(15), draw: [0, 0], opacity: 0 },
          { at: at(15), draw: [1, 1], opacity: 0, ease: EASE.out },
          { at: at(17), draw: [0.94, 1], opacity: 1, ease: EASE.out },
          { at: at(37), draw: [0, 1], opacity: 1 },
          { at: 1, draw: [0, 1], opacity: 1 },
        ],
      },
    ],
  } satisfies IconLoop;
})();

/** Card: the card is swiped, a pull back and a push through with a
 *  tilt, and its stripe reads across from the left as it goes. */
const card = (() => {
  const { duration, at } = timeline(45);
  const swipe = (part: number): LoopTrack => ({
    part,
    frames: [
      { at: 0, translate: [0, 0] },
      { at: at(2), translate: [0, 0], ease: EASE.inOut },
      { at: at(8), translate: [-1.5, 0], ease: EASE.thrust },
      { at: at(16), translate: [2, 0], ease: EASE.out },
      { at: at(34), translate: [0, 0] },
      { at: 1, translate: [0, 0] },
    ],
  });
  return {
    duration,
    tracks: [
      {
        part: "svg",
        frames: [
          { at: 0, rotate: 0, ease: EASE.inOut },
          { at: at(8), rotate: 6, ease: EASE.thrust },
          { at: at(16), rotate: -8, ease: EASE.settle },
          { at: at(36), rotate: 0 },
          { at: 1, rotate: 0 },
        ],
      },
      swipe(0),
      swipe(1),
      {
        part: 1,
        frames: [
          { at: 0, draw: [0, 1] },
          { at: at(6), draw: [0, 1], ease: EASE.in },
          { at: at(13), draw: [1, 1] },
          { at: at(13), draw: [0, 0], ease: EASE.out },
          { at: at(30), draw: [0, 1] },
          { at: 1, draw: [0, 1] },
        ],
      },
    ],
  } satisfies IconLoop;
})();

/** Overview: the four tiles dip and pop back one after another, round the
 *  grid from the top left. */
const overview = (() => {
  const { duration, at } = timeline(42);
  const tile = (
    part: number,
    origin: readonly [number, number],
    start: number,
  ): LoopTrack => ({
    part,
    origin,
    frames: [
      { at: 0, scale: 1 },
      { at: at(start), scale: 1, ease: EASE.in },
      { at: at(start + 5), scale: 0.6, ease: EASE.pop },
      { at: at(start + 14), scale: 1 },
      { at: 1, scale: 1 },
    ],
  });
  // Lucide draws the tiles top left, top right, bottom right, bottom left.
  return {
    duration,
    tracks: [
      tile(0, [6.5, 6.5], 1),
      tile(1, [17.5, 6.5], 5),
      tile(2, [17.5, 17.5], 9),
      tile(3, [6.5, 17.5], 13),
    ],
  } satisfies IconLoop;
})();

/** Agent sessions: the robot crouches and hops, lands with a squash and a
 *  blink, and its antenna springs on the landing. */
const sessions = (() => {
  const { duration, at } = timeline(42);
  const LANDED = at(18);
  /**
   * The hop lifts every part together: on the svg itself a shift would be
   * in CSS pixels. `then` is the part's own move, from the landing on, and
   * `pose` its rest for that move, held through the hop so every frame
   * sets the same properties.
   */
  const hop = (
    part: number,
    then: readonly LoopFrame[] = [{ at: LANDED }],
    pose: Pick<LoopFrame, "rotate" | "draw"> = {},
    origin?: IconPoint,
  ): LoopTrack => ({
    part,
    ...(origin && { origin }),
    frames: [
      { at: 0, translate: [0, 0], ...pose },
      { at: at(6), translate: [0, 0], ...pose, ease: EASE.out },
      { at: at(12), translate: [0, -3.5], ...pose, ease: EASE.in },
      ...then.map((f): LoopFrame => ({ translate: [0, 0], ...pose, ...f })),
      { at: 1, translate: [0, 0], ...pose },
    ],
  });
  // An eye is a short upright stroke: a blink draws it in to its middle,
  // where its round caps leave a dot, then out again.
  const blink: LoopFrame[] = [
    { at: LANDED, draw: [0, 1], ease: EASE.in },
    { at: at(20), draw: [0.45, 0.55], ease: EASE.out },
    { at: at(24), draw: [0, 1] },
  ];
  // The antenna swings on its foot, where it meets the head.
  const spring: LoopFrame[] = [
    { at: LANDED, rotate: 0, ease: EASE.inOut },
    { at: at(22), rotate: -20, ease: EASE.inOut },
    { at: at(26), rotate: 14, ease: EASE.inOut },
    { at: at(30), rotate: -6, ease: EASE.inOut },
    { at: at(34), rotate: 0 },
  ];
  // Lucide draws the antenna, the head, the two ears, then the right eye
  // and the left.
  return {
    duration,
    tracks: [
      {
        part: "svg",
        origin: [12, 20],
        frames: [
          { at: 0, scale: 1, ease: EASE.squashIn },
          { at: at(5), scale: 0.86, ease: EASE.out },
          { at: at(9), scale: 1 },
          { at: LANDED, scale: 1, ease: EASE.out },
          { at: at(21), scale: 0.9, ease: EASE.settle },
          { at: at(30), scale: 1 },
          { at: 1, scale: 1 },
        ],
      },
      hop(0, spring, { rotate: 0 }, [12, 8]),
      hop(1),
      hop(2),
      hop(3),
      hop(4, blink, { draw: [0, 1] }),
      hop(5, blink, { draw: [0, 1] }),
    ],
  } satisfies IconLoop;
})();

/** Usage: the bars drop away and grow back from the axis, short to tall. */
const usage = (() => {
  const { duration, at } = timeline(45);
  // Each bar is drawn from its foot up, so its stretch from 0 is its height.
  const bar = (part: number, start: number): LoopTrack => ({
    part,
    frames: [
      { at: 0, draw: [0, 1] },
      { at: at(start), draw: [0, 1], ease: EASE.in },
      { at: at(start + 6), draw: [0, 0] },
      { at: at(start + 9), draw: [0, 0], ease: EASE.pop },
      { at: at(start + 22), draw: [0, 1] },
      { at: 1, draw: [0, 1] },
    ],
  });
  // Lucide draws the axis, then the bars right, middle (the tallest) and
  // left (the shortest).
  return {
    duration,
    tracks: [bar(3, 1), bar(1, 4), bar(2, 7)],
  } satisfies IconLoop;
})();

/** Docs: the book settles open with a squash, and its spine is drawn down
 *  from the top. */
const docs = (() => {
  const { duration, at } = timeline(42);
  return {
    duration,
    tracks: [
      squash(at, [8, 26], 0.9, [12, 21]),
      {
        part: 0,
        frames: [
          { at: 0, draw: [0, 1] },
          { at: at(4), draw: [0, 1], ease: EASE.in },
          { at: at(9), draw: [0, 0] },
          { at: at(11), draw: [0, 0], ease: EASE.out },
          { at: at(28), draw: [0, 1] },
          { at: 1, draw: [0, 1] },
        ],
      },
    ],
  } satisfies IconLoop;
})();

/** Help: the question is asked again. The mark is wiped back to its top
 *  and written out afresh, its dot pops back in under it, and the circle
 *  dips as the dot lands. (A turn of the whole icon would barely show: a
 *  circle turned looks the same.) */
const help = (() => {
  const { duration, at } = timeline(42);
  // Lucide draws the circle, the mark from its top, then the dot.
  return {
    duration,
    tracks: [
      {
        part: 1,
        frames: [
          { at: 0, draw: [0, 1] },
          { at: at(2), draw: [0, 1], ease: EASE.in },
          { at: at(9), draw: [0, 0] },
          { at: at(11), draw: [0, 0], ease: EASE.out },
          { at: at(25), draw: [0, 1] },
          { at: 1, draw: [0, 1] },
        ],
      },
      {
        part: 2,
        origin: [12, 17],
        frames: [
          { at: 0, scale: 1 },
          { at: at(1), scale: 1, ease: EASE.in },
          { at: at(5), scale: 0 },
          { at: at(22), scale: 0, ease: EASE.pop },
          { at: at(30), scale: 1 },
          { at: 1, scale: 1 },
        ],
      },
      squash(at, [26, 38], 0.92, [12, 12], 22),
    ],
  } satisfies IconLoop;
})();

/** Keys: the key turns a quarter in the lock and back. */
const keys = (() => {
  const { duration, at } = timeline(42);
  return {
    duration,
    tracks: [
      {
        part: "svg",
        origin: [15.5, 8.5],
        frames: [
          { at: 0, rotate: 0, ease: EASE.inOut },
          { at: at(4), rotate: 8, ease: EASE.turn },
          { at: at(16), rotate: -30, ease: EASE.pop },
          { at: at(24), rotate: -30, ease: EASE.inOut },
          { at: at(36), rotate: 0 },
          { at: 1, rotate: 0 },
        ],
      },
    ],
  } satisfies IconLoop;
})();

/** Identities: the card is cleared and filled in again. The photo pops
 *  back first, its shoulders drawn under it, then the two lines are written
 *  from the left, one after the other. */
const identities = (() => {
  const { duration, at } = timeline(42);
  // Lucide draws the lines and the shoulders from their left ends, so a
  // stretch from 0 writes them.
  const write = (part: number, start: number, frames: number): LoopTrack => ({
    part,
    frames: [
      { at: 0, draw: [0, 1] },
      { at: at(2), draw: [0, 1], ease: EASE.in },
      { at: at(7), draw: [0, 0] },
      { at: at(start), draw: [0, 0], ease: EASE.out },
      { at: at(start + frames), draw: [0, 1] },
      { at: 1, draw: [0, 1] },
    ],
  });
  // Lucide draws the upper line, the lower line, the shoulders, the head,
  // then the card.
  return {
    duration,
    tracks: [
      {
        part: 3,
        origin: [9, 11],
        frames: [
          { at: 0, scale: 1 },
          { at: at(2), scale: 1, ease: EASE.in },
          { at: at(7), scale: 0 },
          { at: at(9), scale: 0, ease: EASE.pop },
          { at: at(19), scale: 1 },
          { at: 1, scale: 1 },
        ],
      },
      write(2, 13, 8),
      write(0, 18, 7),
      write(1, 22, 7),
    ],
  } satisfies IconLoop;
})();

/** Every icon with a loop. Keyed by the Lucide component itself, so a row
 *  that changes its icon loses the loop rather than playing a wrong one.
 */
const LOOPS: ReadonlyMap<LucideIcon, IconLoop> = new Map<LucideIcon, IconLoop>([
  [Users, contacts],
  [Activity, activity],
  [CreditCard, card],
  [LayoutGrid, overview],
  [Bot, sessions],
  [ChartColumn, usage],
  [BookOpen, docs],
  [CircleHelp, help],
  [KeyRound, keys],
  [IdCard, identities],
]);

/** The icons that have a loop: the test holds each to a sidebar row. */
export const loopedIcons = (): LucideIcon[] => [...LOOPS.keys()];

/** The hover loop for a sidebar icon, if it has one. */
export const navIconLoop = (icon: LucideIcon): IconLoop | undefined =>
  LOOPS.get(icon);
