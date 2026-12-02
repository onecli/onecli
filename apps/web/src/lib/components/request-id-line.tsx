import { cn } from "@onecli/ui/lib/utils";

export interface RequestIdLineProps {
  requestId: string | null | undefined;
  className?: string;
}

/** The request id under a refusal, to quote when asking for help. */
export const RequestIdLine = ({ requestId, className }: RequestIdLineProps) =>
  requestId ? (
    <span className={cn("mt-1 block text-xs", className)}>
      Request id: <span className="font-mono">{requestId}</span>
    </span>
  ) : null;
