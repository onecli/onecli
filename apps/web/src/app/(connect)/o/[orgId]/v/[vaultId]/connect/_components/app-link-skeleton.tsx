import { ConnectLayout } from "@/app/(connect)/app-connect/_components/connect-layout";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { TextLineSkeleton } from "@/lib/components/text-line-skeleton";
import { AccountLineSkeleton } from "@/lib/connect/account-line-skeleton";
import { LetSessionUseSkeleton } from "@/lib/connect/let-session-use-skeleton";

export interface AppLinkSkeletonProps {
  /** The link names an agent session: its offer has room of its own. */
  session: boolean;
}

/**
 * An app's connect link while it reads whether the vault has the app: the
 * page it stays on when it does (`ConnectDone`), line for line. When the
 * vault does not, the card holds until the app's own connect opens.
 */
export const AppLinkSkeleton = ({ session }: AppLinkSkeletonProps) => (
  <ConnectLayout
    title={
      <>
        <span className="sr-only">Loading</span>
        <TextLineSkeleton width="left-1/2 w-56 -translate-x-1/2" />
      </>
    }
  >
    <div aria-busy="true" className="flex flex-col items-center gap-3 py-4">
      <AccountLineSkeleton />
      {session ? (
        <LetSessionUseSkeleton nothing={null} account={false} />
      ) : (
        <Skeleton className="my-0.5 h-4 w-64" />
      )}
      <ButtonSkeleton
        label="Connect another account"
        outline
        className="max-sm:min-h-11"
      />
      <Skeleton className="my-0.5 h-3 w-24" />
    </div>
  </ConnectLayout>
);
