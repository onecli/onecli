import type { V2Approval } from "@/lib/api/v2-approvals";
import { cn } from "@onecli/ui/lib/utils";
import type { RequestRow } from "./request-reading";
import { RequestText } from "./request-text";
import { isFormatted, isText } from "./request-text-words";

export interface RequestRowsProps {
  app: V2Approval["app"];
  rows: readonly RequestRow[];
}

/**
 * What a waiting request would do, as rows to read: a short value beside
 * its label, a long one in a box under it (`RequestText`). The labels and
 * the values are what was sent, so a browser that translates the page
 * leaves the values alone.
 */
export const RequestRows = ({ app, rows }: RequestRowsProps) => (
  <dl className="flex min-w-0 flex-col gap-2.5">
    {rows.map(({ label, text }, index) => {
      const long = isText(text);
      return (
        // The rows have no id, and a label can repeat.
        <div
          key={index}
          className={cn(
            "grid min-w-0",
            long ? "gap-1.5" : "grid-cols-[min(30%,7rem)_minmax(0,1fr)] gap-3",
          )}
        >
          <dt className="text-muted-foreground wrap-anywhere">{label}</dt>
          {long ? (
            <dd className="min-w-0">
              <RequestText text={text} formatted={isFormatted(app, label)} />
            </dd>
          ) : (
            <dd translate="no" dir="auto" className="wrap-anywhere">
              {text}
            </dd>
          )}
        </div>
      );
    })}
  </dl>
);
