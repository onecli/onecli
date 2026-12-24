import type { ActivityRow } from "@/lib/api/v2-activity";
import { answererWords } from "./activity-words";

export interface AnsweredByProps {
  answeredBy: NonNullable<ActivityRow["answeredBy"]>;
}

/** Who answered a held request, as a quiet line under its badge in the
 *  log. A long name is cut short, and whole on hover. */
export const AnsweredBy = ({ answeredBy }: AnsweredByProps) => {
  const words = answererWords(answeredBy);
  return (
    <span
      className="text-muted-foreground block max-w-36 truncate text-xs"
      title={words}
    >
      {words}
    </span>
  );
};
