import { Lock } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import { PageNotice } from "@/lib/components/page-notice";
import { NOT_AVAILABLE, TRY_AGAIN, TRYING_AGAIN } from "./approve-words";

export interface NotAvailableProps {
  /** The read is on its way again. */
  checking: boolean;
  onRetry: () => void;
}

/**
 * The one picture for a page that is not this person's to see and for a
 * read that failed. It says nothing of which, and leads nowhere. Its button
 * asks again: a read can fail for a moment, and a person who came from a
 * link in a terminal has a request running out behind it.
 */
export const NotAvailable = ({ checking, onRetry }: NotAvailableProps) => (
  <ConnectMain>
    <PageNotice icon={Lock} {...NOT_AVAILABLE}>
      <Button
        type="button"
        variant="outline"
        className="mt-1 max-sm:h-11"
        loading={checking}
        onClick={onRetry}
      >
        {checking ? TRYING_AGAIN : TRY_AGAIN}
      </Button>
    </PageNotice>
  </ConnectMain>
);
