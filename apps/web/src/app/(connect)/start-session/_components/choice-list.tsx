"use client";

import { useId } from "react";
import { Label } from "@onecli/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@onecli/ui/components/radio-group";
import { cn } from "@onecli/ui/lib/utils";

export interface Choice {
  id: string;
  label: string;
}

export interface ChoiceListProps {
  /** What is being picked, read out with the group. */
  label: string;
  choices: Choice[];
  /** The picked id. Empty: nothing is picked yet. */
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}

/** Pick one of a short list. Nothing is picked until the person picks. */
export const ChoiceList = ({
  label,
  choices,
  value,
  onChange,
  disabled = false,
}: ChoiceListProps) => {
  const groupId = useId();
  return (
    <div className="flex flex-col gap-2">
      <p id={groupId} className="text-sm font-medium">
        {label}
      </p>
      <RadioGroup
        aria-labelledby={groupId}
        value={value}
        onValueChange={onChange}
        disabled={disabled}
        className="max-h-64 gap-0 divide-y overflow-y-auto rounded-lg border"
      >
        {choices.map((choice) => (
          <Label
            key={choice.id}
            htmlFor={`${groupId}-${choice.id}`}
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2.5 font-normal hover:bg-muted/50",
              choice.id === value &&
                "bg-primary/10 font-medium text-primary hover:bg-primary/10 dark:text-foreground",
            )}
          >
            <RadioGroupItem value={choice.id} id={`${groupId}-${choice.id}`} />
            {choice.label}
          </Label>
        ))}
      </RadioGroup>
    </div>
  );
};
