import { Unlink } from "lucide-react";
import { PageNotice } from "@/lib/components/page-notice";

/**
 * A link that leads nowhere: its token is not a live one (wrong, cut short
 * when copied, or past its 7 days). One picture for all of them: the page
 * never says which. Only the agent can make a new link.
 */
export const ClaimDeadEnd = () => (
  <PageNotice
    icon={Unlink}
    title="This link does not work"
    words={
      <>
        It may have been cut short when it was copied, or its 7 days are over.
        Ask your agent to run{" "}
        <code className="text-foreground font-mono text-xs" translate="no">
          onecli signup
        </code>{" "}
        again and send you the new link.
      </>
    }
  />
);
