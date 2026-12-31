import { textSpans } from "./text-blocks";

/** One line of an agent's text, with its `code` and its bold words. The
 *  code reads left to right inside a line of any direction. */
export const AgentTextSpans = ({ text }: { text: string }) =>
  textSpans(text).map((span, index) =>
    span.kind === "code" ? (
      <code
        key={index}
        dir="ltr"
        className="bg-muted px-1 py-0.5 font-mono text-[0.92em]"
      >
        {span.text}
      </code>
    ) : span.kind === "strong" ? (
      <strong key={index} className="font-semibold">
        {span.text}
      </strong>
    ) : (
      span.text
    ),
  );
