"use client";

import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { valueProblem, type AddServiceProblem } from "./add-service-words";
import { LlmInlineField } from "./llm-inline-field";
import { LlmRow } from "./llm-row";

export interface LlmKeyRowProps {
  /** "Anthropic API key": the row's title and the input's placeholder. */
  label: string;
  /** Where to get one, in a new tab. */
  keyUrl: string;
  /** A key is on its way, from this line or another: nothing can be sent. */
  pending: boolean;
  /** The key on its way is this line's: its tick spins. */
  sending: boolean;
  /** The API's refusal of the last try, drawn under the field. */
  problem?: AddServiceProblem | null;
  /** The row was opened or closed. */
  onOpenChange: (open: boolean) => void;
  /** Called with the pasted key, trimmed and non-empty. */
  onSubmit: (value: string) => void;
}

/**
 * The API-key method of a provider: one line with "Add key" at the end.
 * Pressing it turns the line into the key's input, with a tick to add and
 * a cross to put the line back (Escape does too, and the keyboard goes
 * back to "Add key"). The key is hidden as it is typed, and it is sent
 * once: there is no name to give, the API names it.
 */
export const LlmKeyRow = ({
  label,
  keyUrl,
  pending,
  sending,
  onOpenChange,
  onSubmit,
  problem: refused = null,
}: LlmKeyRowProps) => {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [tried, setTried] = useState(false);
  const addButton = useRef<HTMLButtonElement | null>(null);
  // Set when the line closes, so the keyboard lands on "Add key" again
  // instead of on the page.
  const refocus = useRef(false);
  const invalid = tried ? valueProblem(value) : null;
  const problem: AddServiceProblem | null = invalid
    ? { message: invalid, requestId: null }
    : refused;

  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    addButton.current?.focus();
  }, [open]);

  const show = (next: boolean) => {
    setOpen(next);
    onOpenChange(next);
    if (!next) {
      refocus.current = true;
      setValue("");
      setTried(false);
    }
  };

  const submit = () => {
    setTried(true);
    if (pending || valueProblem(value) !== null) return;
    onSubmit(value.trim());
  };

  if (!open) {
    return (
      <LlmRow
        label={label}
        link={{ href: keyUrl, words: "Get a key" }}
        control={
          <Button
            ref={addButton}
            type="button"
            variant="outline"
            className="w-full"
            disabled={pending}
            onClick={() => show(true)}
          >
            <Plus aria-hidden="true" />
            Add key
            <span className="sr-only">, {label}</span>
          </Button>
        }
      />
    );
  }

  return (
    <LlmInlineField
      value={value}
      onChange={setValue}
      secret
      placeholder={label}
      fieldLabel={label}
      submitLabel="Add the key"
      link={{ href: keyUrl, words: "Get a key" }}
      pending={pending}
      sending={sending}
      onSubmit={submit}
      onCancel={() => show(false)}
      problem={problem?.message ?? null}
      requestId={problem?.requestId}
      hint={
        <p className="text-muted-foreground text-xs">
          Stored encrypted. Never shown again, never sent to agents.
        </p>
      }
    />
  );
};
