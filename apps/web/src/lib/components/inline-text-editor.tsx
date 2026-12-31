"use client";

import { useCallback, useId, useRef, useState } from "react";
import { Check, Pencil, X } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { cn } from "@onecli/ui/lib/utils";
import { RequestIdLine } from "@/lib/components/request-id-line";

/** Why a save was refused, shown under the field. */
export interface InlineTextProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

export interface InlineTextEditorProps {
  /** The text as it is now. */
  value: string;
  /** The text as the page draws it while it is not being edited. */
  children: React.ReactNode;
  /** The page's title, kept for a screen reader while the field is open.
   *  Only when `children` is that title. */
  heading?: string;
  /** Whether the pencil shows. */
  canEdit: boolean;
  /** The pencil's name: "Rename ci-runner". */
  editLabel: string;
  /** The field's name: "Session name". */
  fieldLabel: string;
  /** The save button's name: "Save name". */
  saveLabel: string;
  maxLength: number;
  placeholder?: string;
  /** The text's own rule, checked before anything is sent: a sentence, or
   *  null when it may be sent. */
  problemOf: (draft: string) => string | null;
  /** Sends the trimmed text. The field closes when it resolves, and stays
   *  open with `problem` under it when it rejects. */
  onSave: (next: string) => Promise<unknown>;
  pending: boolean;
  /** Why the last save was refused. */
  problem: InlineTextProblem | null;
  /** The person changed the text or left: the last refusal is over. */
  onReset: () => void;
}

/** 28px on a pointer, 44px on a phone: a finger needs the room. */
const PHONE_TAP = "max-sm:size-11";

/** The pencil shows under the pointer on its line or on keyboard focus,
 *  and keeps its place while it waits, so nothing moves as it shows. A
 *  screen with no hover (a phone) shows it always. */
const PENCIL_ON_INTENT =
  "transition-opacity duration-150 motion-reduce:transition-none [@media(hover:hover)]:opacity-0 group-hover/edit:opacity-100 focus-visible:opacity-100";

/**
 * A text edited where it is drawn: a pencil beside it, shown on hover and
 * keyboard focus, turns it into a field, with Save and Cancel. Enter saves
 * and Escape cancels. Saving it unchanged sends nothing.
 */
export const InlineTextEditor = ({
  value,
  children,
  heading,
  canEdit,
  editLabel,
  fieldLabel,
  saveLabel,
  maxLength,
  placeholder,
  problemOf,
  onSave,
  pending,
  problem,
  onReset,
}: InlineTextEditorProps) => {
  const errorId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const error = invalid ?? problem?.message ?? null;
  const form = useRef<HTMLFormElement>(null);
  // The field closed with the keyboard in it (or nowhere): the pencil
  // takes it back as it shows again, rather than the page's start.
  const giveBack = useRef(false);
  const pencil = useCallback((node: HTMLButtonElement | null) => {
    if (node === null || !giveBack.current) return;
    giveBack.current = false;
    node.focus();
  }, []);

  const stop = () => {
    const held = document.activeElement;
    giveBack.current =
      held === null ||
      held === document.body ||
      (form.current?.contains(held) ?? false);
    setDraft(null);
    setInvalid(null);
    onReset();
  };

  const save = () => {
    if (draft === null || pending) return;
    const found = problemOf(draft);
    setInvalid(found);
    if (found) return;
    const next = draft.trim();
    if (next === value) return stop();
    onSave(next)
      .then(stop)
      // Shown under the field, which stays open.
      .catch(() => undefined);
  };

  if (draft === null)
    return (
      <div className="group/edit flex w-fit max-w-full min-w-0 items-center gap-1.5">
        {children}
        {canEdit ? (
          <Button
            ref={pencil}
            variant="ghost"
            size="icon-sm"
            className={cn(PHONE_TAP, PENCIL_ON_INTENT)}
            aria-label={editLabel}
            onClick={() => setDraft(value)}
          >
            <Pencil aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    );

  return (
    <form
      ref={form}
      noValidate
      className="flex min-w-0 flex-1 flex-col gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {heading === undefined ? null : <h1 className="sr-only">{heading}</h1>}
      <div className="flex min-w-0 items-center gap-1.5">
        <Input
          autoFocus
          aria-label={fieldLabel}
          value={draft}
          maxLength={maxLength}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          disabled={pending}
          aria-invalid={error !== null}
          aria-describedby={error ? errorId : undefined}
          className="h-9 max-w-sm"
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(null);
            onReset();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !pending) stop();
          }}
        />
        <Button
          type="submit"
          size="icon-sm"
          className={PHONE_TAP}
          aria-label={saveLabel}
          loading={pending}
        >
          <Check aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className={PHONE_TAP}
          aria-label="Cancel"
          disabled={pending}
          onClick={stop}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {error}
          <RequestIdLine requestId={invalid ? null : problem?.requestId} />
        </p>
      ) : null}
    </form>
  );
};
