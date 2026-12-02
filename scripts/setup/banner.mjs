// The OneCLI banner that opens `pnpm run setup`: the >> mark, the name in
// small letters, the robot and a gold key, as on onecli.sh and in the
// onecli.sh/setup and /install scripts.
//
// A 2-column white edge sweeps left to right over half-block pixels: columns
// behind it wear their own colour, columns ahead sit in a dark shell, so the
// picture is revealed rather than printed. Zero dependencies (raw truecolor
// ANSI), and it degrades to one plain line anywhere animation would be noise:
// no TTY, --yes runs, CI, NO_COLOR, dumb terminals, narrow windows.

// Each row is three strings of equal length: the characters, then a palette
// letter for each cell's foreground and background ("." is none).
const PALETTE = {
  a: "#f4fbf7", // robot
  b: "#fff4c2", // key glint
  c: "#ffd75e", // key
  d: "#93e3b4", // the name
  e: "#04261a", // robot eyes
  f: "#3fdc7e", // the mark
  g: "#cfe6d9", // robot neck
};
const ART = [
  [
    "                                            ▄█▄      ▄▄▄ ",
    "............................................aaa......bcc.",
    ".........................................................",
  ],
  [
    "                                  ▄  ▄     █▀█▀█     █▄█ ",
    "..................................d..d.....aaaaa.....ccc.",
    "............................................e.e..........",
  ],
  [
    "▄   ▄      ▄▄▄  ▄▄▄▄   ▄▄▄   ▄▄▄▄ █  ▄     ▀▀▀▀▀      █▄ ",
    "f...f......ddd..dddd...ddd...dddd.d..d.....aaaaa......cc.",
    "............................................ggg..........",
  ],
  [
    " ▀▄  ▀▄   █   █ █   █ █▄▄▄█ █     █  █    ▄▀███▀▄     █▄ ",
    ".ff..ff...d...d.d...d.ddddd.d.....d..d....aaaaaaa.....cc.",
    ".........................................................",
  ],
  [
    "▄▀  ▄▀    ▀▄▄▄▀ █   █ ▀▄▄▄▄ ▀▄▄▄▄ ▀▄ █      █ █       ▀  ",
    "ff..ff....ddddd.d...d.ddddd.ddddd.dd.d......a.a.......c..",
    ".........................................................",
  ],
];
const WIDTH = ART[0][0].length;

const fg = (hex) =>
  `\x1b[38;2;${parseInt(hex.slice(1, 3), 16)};${parseInt(hex.slice(3, 5), 16)};${parseInt(hex.slice(5, 7), 16)}m`;
const bg = (hex) => fg(hex).replace("[38;", "[48;");
const EDGE = fg("#ffffff");
const SHELL = fg("#3d3d3d");
const RESET = "\x1b[0m";
const FRAME_DELAY_MS = 35;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const renderRow = ([chars, fgs, bgs], edge) => {
  let out = "";
  for (let col = 0; col < chars.length; col++) {
    const ch = chars[col];
    if (ch === " ") out += RESET + ch;
    // behind the edge: the cell's own colours
    else if (col < edge - 1)
      out +=
        RESET +
        fg(PALETTE[fgs[col]]) +
        (bgs[col] === "." ? "" : bg(PALETTE[bgs[col]])) +
        ch;
    else if (col <= edge) out += RESET + EDGE + ch;
    else out += RESET + SHELL + ch;
  }
  return out + RESET;
};

const paintFrame = (edge, redraw) => {
  if (redraw) process.stdout.write(`\x1b[${ART.length}F`);
  for (const row of ART)
    process.stdout.write(`\x1b[K${renderRow(row, edge)}\n`);
};

/** Animated banner; one plain line when animation would be noise. */
export const showBanner = async ({ animate = true } = {}) => {
  const rich =
    animate &&
    process.stdout.isTTY &&
    !process.env.CI &&
    !process.env.NO_COLOR &&
    (process.env.TERM ?? "") !== "dumb" &&
    (process.stdout.columns ?? 80) >= WIDTH + 2;

  console.log();
  if (!rich) {
    console.log(">> onecli");
    console.log();
    return;
  }

  const onSigint = () => {
    process.stdout.write(`${RESET}\x1b[?25h\n`);
    process.exit(130);
  };
  // Prepended: index.mjs registered its own SIGINT→exit(130) first, and the
  // first listener to call process.exit wins — the cursor restore must run
  // before that.
  process.prependOnceListener("SIGINT", onSigint);
  process.stdout.write("\x1b[?25l");
  try {
    paintFrame(-2, false);
    for (let edge = 0; edge <= WIDTH + 2; edge++) {
      await sleep(FRAME_DELAY_MS);
      paintFrame(edge, true);
    }
  } finally {
    process.stdout.write(`${RESET}\x1b[?25h`);
    process.removeListener("SIGINT", onSigint);
  }
  console.log();
};
