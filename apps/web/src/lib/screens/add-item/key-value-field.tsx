"use client";

import { useId, useState, type Ref } from "react";
import { Eye, EyeOff, Lock } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Label } from "@onecli/ui/components/label";
import { cn } from "@onecli/ui/lib/utils";

export interface KeyValueFieldProps {
  /** The field's name. "Key" unless said otherwise. */
  label?: string;
  value: string;
  onValueChange: (value: string) => void;
  problem?: string | null;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * Where a key is pasted. It is hidden until the eye is pressed, and it
 * lives only in the form: it is sent once and never read back.
 */
export const KeyValueField = ({
  label = "Key",
  value,
  onValueChange,
  problem,
  placeholder,
  disabled = false,
}: KeyValueFieldProps) => {
  const [shown, setShown] = useState(false);
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={fieldId}>{label}</Label>
      <InputGroup>
        <InputGroupInput
          id={fieldId}
          type={shown ? "text" : "password"}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          className="font-mono"
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? `${hintId} ${errorId}` : hintId}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label="Show the key"
            aria-pressed={shown}
            disabled={disabled}
            onClick={() => setShown((now) => !now)}
          >
            {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <p
        id={hintId}
        className="text-muted-foreground flex items-center gap-1.5 text-xs"
      >
        <Lock className="size-3.5" aria-hidden="true" />
        Encrypted. Never shown again, never sent to agents.
      </p>
      {problem ? (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  );
};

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
