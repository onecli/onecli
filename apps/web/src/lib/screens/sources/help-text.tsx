import type { HelpPart } from "./source-words";

/** Help words, with a command shown as code. */
export const HelpText = ({ parts }: { parts: readonly HelpPart[] }) => (
  <>
    {parts.map((part) =>
      typeof part === "string" ? (
        part
      ) : (
        <code
          key={part.code}
          className="text-foreground font-mono"
          translate="no"
        >
          {part.code}
        </code>
      ),
    )}
  </>
);
