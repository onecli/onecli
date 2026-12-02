import { TriangleAlert } from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@onecli/ui/components/alert";

/**
 * Shown above the approve button. Anyone can start a sign-up and send the
 * link and code to someone else, so the person is told what approving does
 * and when not to.
 */
export const PhishingWarning = () => (
  <Alert>
    <TriangleAlert />
    <AlertTitle>An agent asked to connect</AlertTitle>
    <AlertDescription>
      Approve only if you started this yourself, on a machine you trust. If
      someone sent you this link or this code, deny it: approving would give
      their agent the use of your vault.
    </AlertDescription>
  </Alert>
);
