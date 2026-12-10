"use client";

import { useId, useState } from "react";
import { Eye, EyeOff, Lock } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Label } from "@onecli/ui/components/label";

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
