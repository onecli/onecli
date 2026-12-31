import { cn } from "@onecli/ui/lib/utils";
import { AgentTextSpans } from "./agent-text-spans";
import type { ListItem } from "./text-blocks";

/** How far in each level of a list stands. */
const INDENT = ["", "ps-4", "ps-8", "ps-12"] as const;

/** What stands before an item. A box is said in words as well: it is drawn,
 *  not a control, since the person reads it and does not tick it. */
const markOf = (mark: ListItem["mark"]): React.ReactNode => {
  if (mark === "bullet") return <span aria-hidden="true">•</span>;
  if (mark === "todo" || mark === "done")
    return (
      <>
        <span aria-hidden="true">{mark === "done" ? "☑" : "☐"}</span>
        <span className="sr-only">
          {mark === "done" ? "Done: " : "To do: "}
        </span>
      </>
    );
  return mark.number;
};

/** A list of an agent's text: bullets, numbers or boxes, as it wrote them. */
export const AgentTextList = ({ items }: { items: readonly ListItem[] }) => (
  <ul dir="auto" className="flex flex-col gap-1">
    {items.map(({ mark, text, depth }, index) => (
      <li key={index} className={cn("flex gap-2", INDENT[depth])}>
        <span className="text-muted-foreground shrink-0">{markOf(mark)}</span>
        <span className="min-w-0 whitespace-pre-wrap">
          <AgentTextSpans text={text} />
        </span>
      </li>
    ))}
  </ul>
);
