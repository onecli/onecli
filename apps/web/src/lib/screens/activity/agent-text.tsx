import { Fragment } from "react";
import { AgentTextList } from "./agent-text-list";
import { AgentTextSpans } from "./agent-text-spans";
import { AgentTextTable } from "./agent-text-table";
import { textBlocks, type TextBlock } from "./text-blocks";

export interface AgentTextProps {
  text: string;
}

const blockOf = (block: TextBlock): React.ReactNode => {
  switch (block.kind) {
    case "heading":
      // Not a heading of this page: these are the agent's words.
      return (
        <p dir="auto" className="font-semibold not-first:mt-2">
          <AgentTextSpans text={block.text} />
        </p>
      );
    case "list":
      return <AgentTextList items={block.items} />;
    case "table":
      return <AgentTextTable rows={block.rows} />;
    case "code":
      return (
        <p
          dir="ltr"
          className="bg-muted/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap"
        >
          {block.text}
        </p>
      );
    case "lines":
      return (
        <p dir="auto" className="whitespace-pre-wrap">
          <AgentTextSpans text={block.text} />
        </p>
      );
  }
};

/**
 * An agent's text as the app it goes to will show it: its headings, lists,
 * tables and code (`textBlocks`). Every word is drawn as text: no link, no
 * picture and no markup of the agent's own, and nothing it wrote is left
 * out. Each block reads in the direction of its own words, so Hebrew and
 * Arabic start at the right.
 */
export const AgentText = ({ text }: AgentTextProps) => (
  <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
    {textBlocks(text).map((block, index) => (
      // The blocks have no id, and the text does not change under them.
      <Fragment key={index}>{blockOf(block)}</Fragment>
    ))}
  </div>
);
