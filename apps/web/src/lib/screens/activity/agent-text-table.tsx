import { cn } from "@onecli/ui/lib/utils";
import { AgentTextSpans } from "./agent-text-spans";

/** How many characters a phone shows side by side in the card, and how many
 *  of them each cell's own edges take. */
const PHONE_WIDTH = 36;
const CELL_EDGES = 3;

/** Whether every column fits beside the others on a phone with the longest
 *  word of each kept whole. */
const fitsWhole = (rows: readonly string[][]): boolean => {
  const widths: number[] = [];
  for (const row of rows)
    for (const [column, cell] of row.entries())
      for (const word of cell.split(/\s+/))
        widths[column] = Math.max(
          widths[column] ?? 0,
          word.length + CELL_EDGES,
        );
  return widths.reduce((sum, width) => sum + width, 0) <= PHONE_WIDTH;
};

/** A table of an agent's text. Its first row is the head. A row with more
 *  cells than the head keeps them all. Words are kept whole when they fit
 *  a phone, and broken when they do not: a wide table is never cut, and
 *  has no part that only a sideways scroll shows. */
export const AgentTextTable = ({ rows }: { rows: readonly string[][] }) => (
  <table
    dir="auto"
    className={cn(
      "w-full border-collapse text-xs max-sm:[&_th]:px-1 max-sm:[&_td]:px-1",
      fitsWhole(rows) && "break-words",
    )}
  >
    <thead>
      <tr>
        {rows[0]?.map((cell, index) => (
          <th
            key={index}
            scope="col"
            className="bg-muted/40 border px-2 py-1.5 text-start align-top font-medium"
          >
            <AgentTextSpans text={cell} />
          </th>
        ))}
      </tr>
    </thead>
    <tbody>
      {rows.slice(1).map((row, index) => (
        <tr key={index}>
          {row.map((cell, column) => (
            <td
              key={column}
              className="border px-2 py-1.5 text-start align-top"
            >
              <AgentTextSpans text={cell} />
            </td>
          ))}
        </tr>
      ))}
    </tbody>
  </table>
);
