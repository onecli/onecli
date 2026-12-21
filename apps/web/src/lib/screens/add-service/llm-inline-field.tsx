"use client";

import { useId } from "react";
import { Check, KeyRound, LoaderCircle, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { LlmRow, type LlmRowProps } from "./llm-row";

export interface LlmInlineFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** A key is hidden as it is typed; a sign-in code is not. */
  secret?: boolean;
  placeholder: string;
  /** The field's name for a screen reader. */
  fieldLabel: string;
  /** The tick's name: "Add the key", "Finish signing in". */
  submitLabel: string;
  link: LlmRowProps["link"];
  /** A call is running: the field and the buttons wait for it. */
  pending: boolean;
  /** The running call is this line's: its tick spins. Unset: `pending`. */
  sending?: boolean;
  onSubmit: () => void;
  /** The cross, or Escape: the line goes back to its button. */
  onCancel: () => void;
  /** What went wrong, under the field. */
  problem: string | null;
  /** To quote when asking for help, under a refusal we cannot explain. */
  requestId?: string | null;
  /** What to do next, under the field when nothing went wrong. */
  hint?: React.ReactNode;
  /** Draws the field inside something of the line's (the API key line's
   *  secret manager button). Unset: the field alone. */
  wrapField?: (field: React.ReactNode) => React.ReactNode;
  /** There is something to send. Unset: the field is not empty. */
  ready?: boolean;
}

/**
 * A provider line opened into a field: the input, a tick to send it and a
 * cross to put the line back. Enter sends, Escape goes back. The API key
 * line and the Claude code line both use it.
 */
export const LlmInlineField = ({
  value,
  onChange,
  secret = false,
  placeholder,
  fieldLabel,
  submitLabel,
  link,
  pending,
  sending = pending,
  onSubmit,
  onCancel,
  problem,
  requestId = null,
  hint,
  wrapField = (field) => field,
  ready = value.trim() !== "",
}: LlmInlineFieldProps) => {
  const errorId = useId();

  return (
    <LlmRow
      label={wrapField(
        <InputGroup className="h-8">
          <InputGroupAddon>
            <KeyRound aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type={secret ? "password" : "text"}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder={placeholder}
            aria-label={fieldLabel}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? errorId : undefined}
            autoComplete="off"
            // The dialog leaves Escape to this line (`keepEscapeForLine`).
            data-takes-escape=""
            autoFocus
            spellCheck={false}
            disabled={pending}
            className="font-mono"
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onSubmit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onCancel();
              }
            }}
          />
        </InputGroup>,
      )}
      link={link}
      control={
        <>
          <Button
            type="button"
            size="icon"
            variant={ready ? "brand" : "secondary"}
            aria-label={submitLabel}
            disabled={pending || !ready}
            aria-busy={sending}
            onClick={onSubmit}
          >
            {sending ? (
              <LoaderCircle
                className="size-4 animate-spin"
                aria-hidden="true"
              />
            ) : (
              <Check className="size-4" aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Cancel"
            disabled={pending}
            onClick={onCancel}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </>
      }
      note={
        problem ? (
          <p id={errorId} role="alert" className="text-destructive text-sm">
            {problem}
            <RequestIdLine requestId={requestId} />
          </p>
        ) : (
          hint
        )
      }
    />
  );
};
