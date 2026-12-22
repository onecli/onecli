import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";

/**
 * What a screen shows for an id the API will not answer for. One picture
 * for "does not exist" and "not yours", so a link never tells a stranger
 * that an id is real.
 */
export const ScreenNotFound = () => (
  <Empty>
    <EmptyHeader>
      <EmptyTitle>
        <h1>Not found</h1>
      </EmptyTitle>
      <EmptyDescription>
        This page does not exist, or you do not have access to it.
      </EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      <Button asChild variant="outline">
        <Link href="/">Go to the dashboard</Link>
      </Button>
    </EmptyContent>
  </Empty>
);
