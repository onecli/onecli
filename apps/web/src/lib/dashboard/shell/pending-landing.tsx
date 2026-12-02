import { ScreensShellSkeleton } from "@/lib/dashboard/screens-shell/screens-shell-skeleton";

/**
 * The dashboard while a visitor's landing is still being worked out (the
 * home page, a sign-in that just succeeded, or an old address on its way to
 * its new page): the 3.0 shell's frame over an empty panel. The page is not
 * known yet, and a guessed body would be swapped for another.
 *
 * `children` sits in that panel: an old address's page renders nothing
 * while it forwards, and if it fails instead, its error shows where the
 * page would have been.
 */
export const PendingLanding = ({
  children = null,
}: {
  children?: React.ReactNode;
}) => <ScreensShellSkeleton landing body={children} />;
