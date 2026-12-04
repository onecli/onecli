"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import type { KeyPermission } from "@/lib/api/v2-keys";
import { CheckboxRow } from "@/lib/components/checkbox-row";
import { RequestIdLine } from "@/lib/components/request-id-line";
import {
  KEY_EXPIRY_OPTIONS,
  KEY_NAME_MAX,
  KEY_PERMISSION_WORDS,
  isKeyExpiryChoice,
  type KeyExpiryChoice,
  type KeyProblem,
} from "./key-words";

/** What the person has typed and picked in "New API key". */
export interface NewKeyDraft {
  name: string;
  permissions: readonly KeyPermission[];
  expiry: KeyExpiryChoice;
}

export interface NewKeyFormProps {
  draft: NewKeyDraft;
  onChange: (draft: NewKeyDraft) => void;
  pending: boolean;
  /** Why the last call was refused. */
  problem: KeyProblem | null;
  onSubmit: () => void;
  onCancel: () => void;
}

/**
 * The fields of "New API key". The values live with the dialog, not here,
 * so they are still there after "Confirm it's you".
 */
export const NewKeyForm = ({
  draft,
  onChange,
  pending,
  problem,
  onSubmit,
  onCancel,
}: NewKeyFormProps) => {
  const nameId = useId();
  const nameErrorId = useId();
  const expiryId = useId();
  const permissionsId = useId();
  const nameProblem = problem?.aboutName ? problem.message : null;
  const formProblem = problem && !problem.aboutName ? problem : null;
  const ready = draft.name.trim().length > 0 && draft.permissions.length > 0;

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && ready) onSubmit();
      }}
    >
      <div className="flex flex-col gap-2">
        <Label htmlFor={nameId}>Name</Label>
        <Input
          id={nameId}
          value={draft.name}
          maxLength={KEY_NAME_MAX}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
          placeholder="CI deploy script"
          autoComplete="off"
          autoFocus
          aria-invalid={nameProblem ? true : undefined}
          aria-describedby={nameProblem ? nameErrorId : undefined}
        />
        {nameProblem ? (
          <p id={nameErrorId} role="alert" className="text-destructive text-sm">
            {nameProblem}
          </p>
        ) : null}
      </div>

      <fieldset
        className="flex flex-col gap-3"
        aria-describedby={permissionsId}
      >
        <legend className="mb-2 text-sm font-medium">Permissions</legend>
        {KEY_PERMISSION_WORDS.map((words) => {
          const checked = draft.permissions.includes(words.value);
          return (
            <CheckboxRow
              key={words.value}
              label={words.label}
              line={words.line}
              checked={checked}
              onCheckedChange={(next) =>
                onChange({
                  ...draft,
                  permissions: KEY_PERMISSION_WORDS.map(
                    (each) => each.value,
                  ).filter((value) =>
                    value === words.value
                      ? next
                      : draft.permissions.includes(value),
                  ),
                })
              }
            />
          );
        })}
        <p id={permissionsId} className="text-muted-foreground text-xs">
          {draft.permissions.length === 0
            ? "Pick at least one."
            : "A key acts as you, in the vaults you can use."}
        </p>
      </fieldset>

      <div className="flex flex-col gap-2">
        <Label htmlFor={expiryId}>Expires</Label>
        <Select
          value={draft.expiry}
          onValueChange={(value) => {
            if (isKeyExpiryChoice(value)) onChange({ ...draft, expiry: value });
          }}
        >
          <SelectTrigger id={expiryId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {KEY_EXPIRY_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {formProblem ? (
        <p role="alert" className="text-destructive text-sm">
          {formProblem.message}
          <RequestIdLine requestId={formProblem.requestId} />
        </p>
      ) : null}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={pending}
        >
          Cancel
        </Button>
        <Button type="submit" loading={pending} disabled={!ready}>
          {pending ? "Creating…" : "Create key"}
        </Button>
      </DialogFooter>
    </form>
  );
};
