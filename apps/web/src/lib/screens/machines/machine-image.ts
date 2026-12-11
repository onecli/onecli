/**
 * A machine's own image, made from its id: the same machine always has the
 * same image, a rename does not change it, and no one picks it. The agent
 * sessions a machine starts show it too.
 *
 * The rule ("Tiles, pixel steps"): a 32 by 32 square has four quarters
 * inside a margin. The id picks, for each quarter, one of six fills:
 * empty, full, or a three-step staircase in one of its four corners. It
 * also picks one of three colourways. A layout with fewer than two filled
 * quarters, or with four alike, is skipped for the next one. Machines
 * differ by shape, not by colour alone.
 */

const GREEN = "#0b5530";
const TINT = "#dcefe2";
const SAND = "#ece5cb";

const COLOURWAYS = [
  { background: TINT, foreground: GREEN },
  { background: SAND, foreground: GREEN },
  { background: GREEN, foreground: TINT },
] as const;

/** The square's side, in the units every rectangle is given in. */
export const MACHINE_IMAGE_SIZE = 32;

export interface MachineImageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MachineImage {
  background: string;
  foreground: string;
  /** The filled rectangles, drawn in `foreground` over `background`. */
  rects: MachineImageRect[];
}

/** FNV-1a over the seed's UTF-16 units. */
const hash = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

/** Mulberry32, seeded by the id: the same picks for the same id. */
const picker = (seed: string) => {
  let a = hash(`tiles:${seed}`);
  const next = (): number => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (choices: number): number => Math.floor(next() * choices);
};

const QUARTERS = [0, 1, 2, 3] as const;
const QUARTER = 12;
const STEP = 4;
const MARGIN = 4;

/** `seed`: the machine's id. */
export const machineImage = (seed: string): MachineImage => {
  const pick = picker(seed);
  const colourway = COLOURWAYS[pick(COLOURWAYS.length)] ?? COLOURWAYS[0];
  let fills: number[];
  do {
    fills = QUARTERS.map(() => pick(6));
  } while (
    fills.filter((fill) => fill > 0).length < 2 ||
    fills.every((fill) => fill === fills[0])
  );

  const rects: MachineImageRect[] = [];
  fills.forEach((fill, quarter) => {
    if (fill === 0) return;
    const x = MARGIN + (quarter % 2) * QUARTER;
    const y = MARGIN + (quarter >> 1) * QUARTER;
    if (fill === 1) {
      rects.push({ x, y, width: QUARTER, height: QUARTER });
      return;
    }
    // A staircase: three rows, each a step wider or narrower than the
    // last, against the quarter's left or right edge.
    const corner = fill - 2;
    const widens = corner === 0 || corner === 1;
    const right = corner === 0 || corner === 3;
    for (let row = 0; row < 3; row += 1) {
      const steps = widens ? row + 1 : 3 - row;
      rects.push({
        x: right ? x + QUARTER - steps * STEP : x,
        y: y + row * STEP,
        width: steps * STEP,
        height: STEP,
      });
    }
  });
  return { ...colourway, rects };
};
