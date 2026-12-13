"use client";

import { useState, type Ref } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { cn } from "@onecli/ui/lib/utils";

export interface CompactKeyValueFieldProps {
  value: string;
  onValueChange: (value: string) => void;
  /** Something is wrong: the field is marked, the words are shown by the row. */
  invalid?: boolean;
  /** The id of the line that says what is wrong, when there is one. */
  describedBy?: string;
  placeholder?: string;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  className?: string;
}

/**
 * The key field with no label, hint or problem line of its own, to sit
 * inside a row that already says what it is. It is named for a screen
 * reader; the eye shows the key until pressed again.
 */
export const CompactKeyValueField = ({
  value,
  onValueChange,
  invalid = false,
  describedBy,
  placeholder = "Paste the key",
  disabled = false,
  inputRef,
  className,
}: CompactKeyValueFieldProps) => {
  const [shown, setShown] = useState(false);

  return (
    <span className={cn("relative min-w-0", className)}>
      <Input
        ref={inputRef}
        type={shown ? "text" : "password"}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        aria-label="API key or secret"
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        className="h-[30px] px-2.5 pr-9 font-mono text-[13px] md:text-[13px]"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Show the key"
        aria-pressed={shown}
        disabled={disabled}
        onClick={() => setShown((now) => !now)}
        className="text-muted-foreground hover:text-foreground absolute top-[3px] right-[3px] rounded-none"
      >
        {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
      </Button>
    </span>
  );
};
