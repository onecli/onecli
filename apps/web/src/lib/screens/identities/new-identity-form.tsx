"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { NameField } from "@/lib/components/name-field";
import { RequestIdLine } from "@/lib/components/request-id-line";
import type { KeyProblem } from "@/lib/screens/keys/key-words";
import { AuthKeyExpiryField } from "./auth-key-expiry-field";
import {
  IDENTITY_DESCRIPTION_MAX,
  IDENTITY_NAME_MAX,
  type AuthKeyExpiryChoice,
} from "./identity-words";

/** What the person has typed and picked in "New identity". */
export interface NewIdentityDraft {
  name: string;
  description: string;
  /** When the first auth key ends. */
  expiry: AuthKeyExpiryChoice;
}

export interface NewIdentityFormProps {
  draft: NewIdentityDraft;
  onChange: (draft: NewIdentityDraft) => void;
  pending: boolean;
  /** Why the last call was refused. */
  problem: KeyProblem | null;
  onSubmit: () => void;
  onCancel: () => void;
}

/** The fields of "New identity". The values live with the dialog. */
export const NewIdentityForm = ({
  draft,
  onChange,
  pending,
  problem,
  onSubmit,
  onCancel,
}: NewIdentityFormProps) => {
  const descriptionId = useId();
  const nameProblem = problem?.aboutName ? problem.message : null;
  const formProblem = problem && !problem.aboutName ? problem : null;
  const ready = draft.name.trim().length > 0;

  return (
    <form
      noValidate
      className="flex flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && ready) onSubmit();
      }}
    >
      <NameField
        value={draft.name}
        onChange={(name) => onChange({ ...draft, name })}
        maxLength={IDENTITY_NAME_MAX}
        placeholder="ci-runner"
        problem={nameProblem}
      />

      <div className="flex flex-col gap-2">
        <Label htmlFor={descriptionId}>
          Description{" "}
          <span className="text-muted-foreground font-normal">(optional)</span>
        </Label>
        <Input
          id={descriptionId}
          value={draft.description}
          maxLength={IDENTITY_DESCRIPTION_MAX}
          onChange={(event) =>
            onChange({ ...draft, description: event.target.value })
          }
          placeholder="Where it runs, and what for"
          autoComplete="off"
        />
      </div>

      <AuthKeyExpiryField
        label="Its first auth key expires"
        value={draft.expiry}
        onChange={(expiry) => onChange({ ...draft, expiry })}
      />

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
          {pending ? "Creating…" : "Create identity"}
        </Button>
      </DialogFooter>
    </form>
  );
};
