import { Button } from "@onecli/ui/components/button";
import { COULD_NOT_CHECK, TRY_AGAIN, TRYING_AGAIN } from "./approve-words";

export interface CheckFailedProps {
  /** The read is on its way again. */
  checking: boolean;
  onRetry: () => void;
}

/**
 * The read of waiting requests failed, as the Activity screen's waiting
 * box says it. A request already on the card stays under this.
 */
export const CheckFailed = ({ checking, onRetry }: CheckFailedProps) => (
  <div
    role="alert"
    className="border-ask-border bg-ask-wash text-ask-foreground flex flex-col gap-3 rounded-lg border px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
  >
    <span>{COULD_NOT_CHECK}</span>
    <Button
      size="sm"
      variant="outline"
      className="max-sm:h-11"
      onClick={onRetry}
      loading={checking}
    >
      {checking ? TRYING_AGAIN : TRY_AGAIN}
    </Button>
  </div>
);
