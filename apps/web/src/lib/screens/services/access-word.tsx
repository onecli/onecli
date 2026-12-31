import { Ban, Check, Hand } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { PermissionLevel } from "@/lib/api/v2-services";
import type { Side } from "./access-words";
import { LEVELS } from "./permissions-draft";

/** Each level's mark, and its colour in the mark and in the bar. */
const MARKS = {
  allow: { Icon: Check, color: "text-allow" },
  // The blue the permissions panel gives "Needs approval".
  ask: { Icon: Hand, color: "text-blue-600 dark:text-blue-400" },
  // The red the permissions panel gives a chosen "Never".
  never: { Icon: Ban, color: "text-destructive-foreground" },
} as const satisfies Record<
  PermissionLevel,
  { Icon: typeof Check; color: string }
>;

export interface AccessWordProps {
  /** "Read" or "Write". */
  word: string;
  side: Side;
}

/**
 * One side of a service in a list row: its level's mark, then the word,
 * grey and struck through when blocked. A side that is not all at one level
 * gets a thin bar under the word, split by how much of it is at each. Neither
 * is the only sign: what holds the pair says both in words.
 */
export const AccessWord = ({
  word,
  side: { access, mix },
}: AccessWordProps) => {
  const { Icon, color } = MARKS[access];
  return (
    <span
      data-access={access}
      data-mixed={mix ? "" : undefined}
      className={cn(
        "inline-flex w-16 items-center gap-1.5",
        access === "never" && "text-muted-foreground",
      )}
    >
      <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", color)} />
      <span className="relative">
        <span className={cn(access === "never" && "line-through")}>{word}</span>
        {mix ? (
          <span
            aria-hidden="true"
            className="absolute inset-x-0 -bottom-1 flex h-0.5 gap-px"
          >
            {LEVELS.map((level) =>
              mix[level] > 0 ? (
                <span
                  key={level}
                  className={cn("min-w-1 bg-current", MARKS[level].color)}
                  style={{ flexGrow: mix[level] }}
                />
              ) : null,
            )}
          </span>
        ) : null}
      </span>
    </span>
  );
};
