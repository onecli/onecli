import type { V2Approval } from "@/lib/api/v2-approvals";

/** The button under a long text, folded and open. */
export const SHOW_ALL_TEXT = "Show all text";
export const SHOW_LESS = "Show less";
/** The same button on a text the gateway cut: it cannot show all of it. */
export const SHOW_MORE = "Show more";

/** Under a text the gateway cut. */
export const ONLY_A_PART = "The text is longer. Only part of it is shown here.";

/** Past this, or with a line break, a value has a box of its own. The
 *  gateway's cards apply the same rule (`LONG_VALUE_CHARS`). */
const SHORT_VALUE_MAX = 80;

/** More than fits the box: its lines, or its characters once they wrap. */
const FOLD_LINES = 8;
const FOLD_CHARACTERS = 600;

/** Where the gateway cuts a value (`MAX_VALUE_LEN`, `MAX_BODY_LEN` and
 *  `MAX_SNIPPET_LEN` in `summary/src/lib.rs`, and half of the first for
 *  each side of an edit in `summary/src/change.rs`). A cut one is exactly
 *  that long and ends with "…". */
const CUT_AT = new Set([120, 240, 500, 1_800]);
/** What the gateway writes before a value of an edit. */
const EDIT_LEAD = /^(?:…|\(new\) |\(removed\) )/;

const lengthOf = (text: string): number => Array.from(text).length;

/** Whether a value is text to read rather than a word beside its label. */
export const isText = (value: string): boolean =>
  value.includes("\n") || lengthOf(value) > SHORT_VALUE_MAX;

/** The lines a text takes. A blank line between two paragraphs is not
 *  counted, and each one after it is: words pushed down by empty lines are
 *  under the fold, where the button says there is more. */
const linesOf = (text: string): number =>
  text
    .split("\n")
    .filter(
      (line, at, lines) => line.trim() !== "" || lines[at - 1]?.trim() === "",
    ).length;

/** Whether a text is folded when it is first shown. */
export const isLongText = (text: string): boolean =>
  linesOf(text) > FOLD_LINES || lengthOf(text) > FOLD_CHARACTERS;

const isCut = (value: string): boolean =>
  value.endsWith("…") && CUT_AT.has(lengthOf(value));

/** Whether the gateway shows only a part of a text, or of a side of an edit
 *  ("Old → New"). */
export const wasCut = (text: string): boolean =>
  isCut(text) ||
  text.split(" → ").some((side) => isCut(side.replace(EDIT_LEAD, "")));

/** The apps that show an issue's or a comment's text formatted, and the
 *  rows that hold it, as the gateway labels them: `Input` is a GraphQL
 *  call's, `Content › Raw` a Bitbucket issue's. Everywhere else a text is
 *  drawn as it was sent: an email shows its asterisks to whoever gets it. */
const FORMATTING_APPS = new Set([
  "github",
  "github-app",
  "gitlab",
  "bitbucket",
  "linear",
]);
const FORMATTED_LABELS = new Set([
  "Body",
  "Description",
  "Input › Body",
  "Input › Description",
  "Content › Raw",
]);

/** Whether the app shows this row's text formatted. */
export const isFormatted = (app: V2Approval["app"], label: string): boolean =>
  app !== null && FORMATTING_APPS.has(app) && FORMATTED_LABELS.has(label);
