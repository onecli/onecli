import { CircleAlert, Hand, Info, KeyRound, Plus } from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@onecli/ui/components/alert";
import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@onecli/ui/components/empty";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

export const FeedbackBlock = () => (
  <GalleryBlock
    name="Alert, Empty and Skeleton"
    summary="Inline messages, first-use screens with one action, and loading rows."
  >
    <StateCell state="alert: info" wide>
      <Alert>
        <Info />
        <AlertTitle>Applies on the next request</AlertTitle>
        <AlertDescription>
          Every agent session on Engineering picks this up at once.
        </AlertDescription>
      </Alert>
    </StateCell>
    <StateCell state="alert: error" wide>
      <Alert variant="destructive">
        <CircleAlert />
        <AlertTitle>Could not move the service</AlertTitle>
        <AlertDescription>Nothing changed. Try again.</AlertDescription>
      </Alert>
    </StateCell>
    <StateCell state="alert: needs approval (tokens on use)" wide>
      <Alert className="border-ask-border bg-ask-wash text-ask-foreground">
        <Hand />
        <AlertTitle>1 request waiting on you</AlertTitle>
        <AlertDescription className="text-ask-foreground/90">
          Engineering · qa-7f3a wants to refund a test charge.
        </AlertDescription>
      </Alert>
    </StateCell>
    <StateCell state="empty, with action" wide>
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <KeyRound />
          </EmptyMedia>
          <EmptyTitle>No services yet</EmptyTitle>
          <EmptyDescription>
            Add a connected app, an API key or an LLM key. Agent sessions on
            this vault can use it at once.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="brand">
            <Plus />
            Add service
          </Button>
        </EmptyContent>
      </Empty>
    </StateCell>
    <StateCell state="empty, without action" wide>
      <Empty>
        <EmptyHeader>
          <EmptyTitle>Nothing waiting</EmptyTitle>
          <EmptyDescription>
            Requests that need you show up here and on the bell.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    </StateCell>
    <StateCell state="loading rows" wide stack>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex items-center gap-3">
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-5 w-28" />
        </div>
      ))}
    </StateCell>
  </GalleryBlock>
);
