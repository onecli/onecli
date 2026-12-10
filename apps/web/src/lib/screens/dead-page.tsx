import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";

export interface DeadPageProps {
  /** The URL of the same list at its first page. */
  firstHref: string;
}

/**
 * A later page of a list that is no longer there: a cursor the API no
 * longer takes, or a page whose rows have all gone. It is a dead link and
 * not a failure, so it offers the first page and no Try again.
 */
export const DeadPage = ({ firstHref }: DeadPageProps) => (
  <Empty className="bg-card rounded-lg border">
    <EmptyHeader>
      <EmptyTitle>Nothing on this page</EmptyTitle>
      <EmptyDescription>
        This link points to a page of the list that is no longer there.
      </EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      <Button asChild variant="outline">
        <Link href={firstHref}>Go to the first page</Link>
      </Button>
    </EmptyContent>
  </Empty>
);
