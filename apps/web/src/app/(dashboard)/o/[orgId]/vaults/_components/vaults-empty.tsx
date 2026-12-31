"use client";

import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";

export type VaultsEmptyKind =
  /** A search with no match. */
  | "no-match"
  /** No vault the person can use in this organization. */
  | "none"
  /** A page link that no longer points anywhere. */
  | "gone-page";

export interface VaultsEmptyProps {
  kind: VaultsEmptyKind;
  /** The search, for "no-match". */
  q?: string;
  /** The first page of the list, for "gone-page". */
  firstHref: string;
  onClearSearch: () => void;
  onNewVault: () => void;
}

/** What the vaults list shows when it has no rows, and what to do next. */
export const VaultsEmpty = ({
  kind,
  q = "",
  firstHref,
  onClearSearch,
  onNewVault,
}: VaultsEmptyProps) => (
  <Empty className="bg-card rounded-lg border">
    <EmptyHeader>
      <EmptyTitle>
        {kind === "no-match"
          ? "No vaults match"
          : kind === "none"
            ? "No vaults yet"
            : "Nothing on this page"}
      </EmptyTitle>
      <EmptyDescription>
        {kind === "no-match" ? (
          <>
            No vault has a name containing{" "}
            <span className="text-foreground font-medium break-all">{q}</span>.
          </>
        ) : kind === "none" ? (
          "You cannot use any vault in this organization yet. Make one to hold the services your agents use."
        ) : (
          "This link points to a page of the list that is no longer there."
        )}
      </EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      {kind === "no-match" ? (
        <Button variant="outline" onClick={onClearSearch}>
          Clear search
        </Button>
      ) : kind === "none" ? (
        <Button onClick={onNewVault}>New vault</Button>
      ) : (
        <Button asChild variant="outline">
          <Link href={firstHref}>Go to the first page</Link>
        </Button>
      )}
    </EmptyContent>
  </Empty>
);
