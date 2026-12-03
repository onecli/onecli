"use client";

import { Plug } from "lucide-react";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@onecli/ui/components/empty";

export interface ConnectBlockProps {
  /** Connect an agent. */
  action: React.ReactNode;
  /** Whose items the agent can use once connected: this vault's (the
   *  default, on a vault's tab), or those of the vault the person picks. */
  reach?: "this vault" | "the vault you pick";
}

/** What a list with no agents shows: one way in, Connect an agent. */
export const ConnectBlock = ({
  action,
  reach = "this vault",
}: ConnectBlockProps) => (
  <Empty className="bg-card rounded-lg border">
    <EmptyHeader>
      <EmptyMedia variant="icon">
        <Plug aria-hidden="true" />
      </EmptyMedia>
      <EmptyTitle>No agents yet</EmptyTitle>
      <EmptyDescription>
        Say where it runs, and your agent connects it. It can then use every
        item in {reach}, and nothing else.
      </EmptyDescription>
    </EmptyHeader>
    <EmptyContent>{action}</EmptyContent>
  </Empty>
);
