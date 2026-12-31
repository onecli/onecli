/**
 * An agent's long text, taken apart into the blocks a person reads:
 * headings, lists, tables, code and plain lines. It is for text an app
 * shows formatted (an issue's description), so the person reads what the
 * agent sends as the app will show it.
 *
 * It is read by one who decides on it, so nothing in it may go missing.
 * Only the marks that say how a line is drawn are taken out (`#`, `|`,
 * `- [ ]`, the rule under a table's head, a code fence). Everything else
 * stays as it was sent: a link keeps its address in sight, an image is its
 * own source, and a comment or a tag is plain text. A Markdown library
 * would hide some of those.
 */

export interface ListItem {
  /** What stands before the text: a bullet, its number, or a box. */
  mark: "bullet" | "todo" | "done" | { number: string };
  text: string;
  /** How many levels in it stands, 0 to 3. */
  depth: number;
}

export type TextBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: ListItem[] }
  | { kind: "table"; rows: string[][] }
  | { kind: "code"; text: string }
  | { kind: "lines"; text: string };

const HEADING = /^#{1,6}\s+(\S.*)$/;
const ITEM = /^(\s*)(?:[-*+]|(\d{1,9}[.)]))\s+(\S.*)$/;
const BOX = /^\[([ xX])\]\s+(\S.*)$/;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
/** The line under a table's head: `|---|:--:|`. It holds a pipe. */
const TABLE_RULE = /^(?=.*\|)\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

const MAX_DEPTH = 3;

const isBlank = (line: string | undefined): boolean =>
  line === undefined || line.trim() === "";

/** `| a | b |` as `["a", "b"]`. An escaped pipe is a pipe of its cell. */
const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll("\\|", "|"));

const itemOf = (line: string): ListItem | null => {
  const [, indent = "", number, rest = ""] = line.match(ITEM) ?? [];
  if (rest === "") return null;
  const [, box, boxed = ""] = rest.match(BOX) ?? [];
  const spaces = indent.replaceAll("\t", "    ").length;
  return {
    mark:
      box === undefined
        ? number === undefined
          ? "bullet"
          : { number }
        : box === " "
          ? "todo"
          : "done",
    text: box === undefined ? rest : boxed,
    depth: Math.min(MAX_DEPTH, Math.floor(spaces / 2)),
  };
};

export const textBlocks = (text: string): TextBlock[] => {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const blocks: TextBlock[] = [];
  const last = () => blocks.at(-1);
  // A blank line ends the block before it.
  let open = false;

  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    if (isBlank(line)) {
      open = false;
      continue;
    }

    const [, fence, info = ""] = line.match(FENCE) ?? [];
    if (fence !== undefined) {
      // The word after the fence is text too: it is kept as a first line.
      const code = info.trim() === "" ? [] : [info.trim()];
      for (at += 1; at < lines.length; at += 1) {
        const inside = lines[at] ?? "";
        if (inside.trim().startsWith(fence) && isFenceEnd(inside, fence)) break;
        code.push(inside);
      }
      blocks.push({ kind: "code", text: code.join("\n") });
      open = false;
      continue;
    }

    const heading = line.match(HEADING)?.[1];
    if (heading !== undefined) {
      blocks.push({ kind: "heading", text: heading });
      open = false;
      continue;
    }

    if (line.includes("|") && TABLE_RULE.test(lines[at + 1] ?? "")) {
      const rows = [cellsOf(line)];
      for (at += 2; at < lines.length; at += 1) {
        const row = lines[at] ?? "";
        if (isBlank(row) || !row.includes("|")) break;
        rows.push(cellsOf(row));
      }
      at -= 1;
      blocks.push({ kind: "table", rows });
      open = false;
      continue;
    }

    const block = last();
    const item = itemOf(line);
    if (item) {
      if (open && block?.kind === "list") block.items.push(item);
      else blocks.push({ kind: "list", items: [item] });
      open = true;
      continue;
    }

    // A line set in under an item goes on with that item.
    const under = block?.kind === "list" ? block.items.at(-1) : undefined;
    if (open && under && /^\s/.test(line)) {
      under.text += `\n${line.trim()}`;
      continue;
    }
    if (open && block?.kind === "lines") block.text += `\n${line}`;
    else blocks.push({ kind: "lines", text: line });
    open = true;
  }
  return blocks;
};

/** A fence is closed by a line of nothing but its own marks. */
const isFenceEnd = (line: string, fence: string): boolean => {
  const marks = line.trim();
  const [mark = ""] = fence;
  return marks.length >= fence.length && marks.replaceAll(mark, "") === "";
};

export type TextSpan =
  | { kind: "plain"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; text: string };

const SPAN = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/;

/** One line's own marks: `code` and **bold**. Anything else is left as it
 *  was sent, a link and its address included. */
export const textSpans = (text: string): TextSpan[] =>
  text
    .split(SPAN)
    .filter((part) => part !== "")
    .map((part) =>
      !SPAN.test(part)
        ? { kind: "plain", text: part }
        : part.startsWith("`")
          ? { kind: "code", text: part.slice(1, -1) }
          : { kind: "strong", text: part.slice(2, -2) },
    );
