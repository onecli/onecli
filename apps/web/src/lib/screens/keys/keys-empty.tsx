"use client";

import { Button } from "@onecli/ui/components/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@onecli/ui/components/empty";

export interface KeysEmptyProps {
  onNewKey: () => void;
}

/** What the keys list shows when the person has no key. */
export const KeysEmpty = ({ onNewKey }: KeysEmptyProps) => (
  <Empty className="bg-card rounded-lg border">
    <EmptyHeader>
      <EmptyTitle>No API keys yet</EmptyTitle>
      <EmptyDescription>
        Make one to call OneCLI from a script or CI.
      </EmptyDescription>
    </EmptyHeader>
    <EmptyContent>
      <Button onClick={onNewKey}>New key</Button>
    </EmptyContent>
  </Empty>
);
