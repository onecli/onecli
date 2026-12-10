import { TriangleAlert } from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@onecli/ui/components/alert";
import { ONLY_IF_YOURS } from "./start-session-words";

export interface PhishingWarningProps {
  /** The code the person typed, or the link carried. */
  userCode: string;
}

/**
 * The top of the approve step. Anyone can ask for a session without
 * signing in and send its link to someone else, and a link carries the
 * code, so the person may have typed nothing. So the code is shown here,
 * large, to hold against the one their own agent printed, with when to go
 * on and when not to.
 */
export const PhishingWarning = ({ userCode }: PhishingWarningProps) => (
  <Alert>
    <TriangleAlert />
    {/* The whole sentence, on as many lines as it needs. */}
    <AlertTitle className="line-clamp-none">{ONLY_IF_YOURS}</AlertTitle>
    <AlertDescription>
      <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span>The code you are answering</span>
        <span className="text-foreground font-mono text-2xl font-semibold tracking-widest break-all">
          {userCode.toUpperCase()}
        </span>
      </p>
      <p>
        If someone sent you this link or this code, deny it: approving would
        give their agent the use of the services you tick.
      </p>
    </AlertDescription>
  </Alert>
);
