import { cn } from "@onecli/ui/lib/utils";
import { statusTone } from "./activity-words";

/** The colour of a status number: 2xx quiet, 4xx plain, 5xx red. */
const STATUS_CLASS = {
  ok: "text-muted-foreground",
  client: "text-foreground",
  server: "text-destructive",
  other: "text-muted-foreground",
} as const;

/** The HTTP status the agent got, coloured by its class. */
export const StatusCode = ({ status }: { status: number }) => (
  <span
    className={cn(
      "font-mono text-xs font-medium tabular-nums",
      STATUS_CLASS[statusTone(status)],
    )}
  >
    {status}
  </span>
);
