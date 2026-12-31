import { Skeleton } from "@onecli/ui/components/skeleton";
import { AccountLineSkeleton } from "./account-line-skeleton";

export interface LetSessionUseSkeletonProps {
  /** Why the session gets nothing from the service, when the page knows it
   *  already. */
  nothing: string | null;
  /** The account is named here, above the question. */
  account: boolean;
}

/** `LetSessionUse` while the session is read: its lines and its button at
 *  their heights, so nothing moves when it is drawn. `nothing` is laid out
 *  in its own words, unseen: only they say how many lines they take at this
 *  width. */
export const LetSessionUseSkeleton = ({
  nothing,
  account,
}: LetSessionUseSkeletonProps) => (
  <div aria-busy="true" className="flex w-full flex-col items-center gap-3">
    <span className="sr-only">Loading</span>
    <div className="flex flex-col items-center gap-1">
      {account ? <AccountLineSkeleton /> : null}
      <Skeleton className="my-0.5 h-4 w-44" />
      <Skeleton className="my-0.5 h-3 w-28" />
      {nothing !== null ? (
        <Skeleton
          aria-hidden="true"
          className="text-xs text-balance wrap-anywhere text-transparent select-none"
        >
          {nothing}
        </Skeleton>
      ) : null}
    </div>
    <Skeleton className="h-9 w-44 max-sm:h-11" />
    <Skeleton className="my-0.5 h-3 w-32" />
  </div>
);
