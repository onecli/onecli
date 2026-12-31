"use client";

import { ChevronLeft } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { DialogHeader, DialogTitle } from "@onecli/ui/components/dialog";

export interface StepHeaderProps {
  title: string;
  /** A mark before the title: the sandbox's. */
  mark?: React.ReactNode;
  /** Back to the step before. Left out: nothing to go back to. */
  onBack?: () => void;
  /** A call is on its way: Back would drop what it brings (a token, an
   *  auth key), so it waits. */
  backDisabled?: boolean;
  /** The title takes the keyboard when a step opens, so a screen reader
   *  reads where it is. */
  titleRef?: React.Ref<HTMLHeadingElement>;
}

/** The top of each step: Back, the step's mark and its title. */
export const StepHeader = ({
  title,
  mark,
  onBack,
  backDisabled,
  titleRef,
}: StepHeaderProps) => (
  <DialogHeader className="min-w-0 flex-row items-center gap-2 pr-6">
    {onBack ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Back"
        className="-ml-2 shrink-0"
        disabled={backDisabled}
        onClick={onBack}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
    ) : null}
    {mark}
    <DialogTitle ref={titleRef} tabIndex={-1} className="min-w-0 outline-none">
      {title}
    </DialogTitle>
  </DialogHeader>
);
