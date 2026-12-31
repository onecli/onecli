"use client";

import { Button } from "@onecli/ui/components/button";

export interface ShowMoreProps {
  /** What the list holds, for the failure line: "auth keys". */
  noun: string;
  /** The list has another page. */
  hasMore: boolean;
  loading: boolean;
  /** The last try for the next page failed. */
  failed: boolean;
  onMore: () => void;
}

/**
 * "Show more" under a list that adds its next page to the rows on screen.
 * A next page that fails says so beside the button, which tries again.
 * Nothing is drawn once the list has no more.
 */
export const ShowMore = ({
  noun,
  hasMore,
  loading,
  failed,
  onMore,
}: ShowMoreProps) =>
  hasMore ? (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" loading={loading} onClick={onMore}>
        {loading ? "Loading…" : "Show more"}
      </Button>
      {failed && !loading ? (
        <p role="alert" className="text-destructive text-sm">
          Could not load more {noun}. Try again.
        </p>
      ) : null}
    </div>
  ) : null;
