"use client";

import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { NameField } from "@/lib/components/name-field";
import { RequestIdLine } from "@/lib/components/request-id-line";
import type { KeyProblem } from "@/lib/screens/keys/key-words";
import { AuthKeyExpiryField } from "./auth-key-expiry-field";
import { AUTH_KEY_NAME_MAX, type AuthKeyExpiryChoice } from "./identity-words";

/** What the person has typed and picked in "New auth key". */
export interface NewAuthKeyDraft {
  name: string;
  expiry: AuthKeyExpiryChoice;
}

export interface NewAuthKeyFormProps {
  draft: NewAuthKeyDraft;
  onChange: (draft: NewAuthKeyDraft) => void;
  pending: boolean;
  /** Why the last call was refused. */
  problem: KeyProblem | null;
  onSubmit: () => void;
  onCancel: () => void;
}

/** The fields of "New auth key". The values live with the dialog. */
export const NewAuthKeyForm = ({
  draft,
  onChange,
  pending,
  problem,
  onSubmit,
  onCancel,
}: NewAuthKeyFormProps) => {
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
        maxLength={AUTH_KEY_NAME_MAX}
        placeholder="GitHub Actions"
        problem={nameProblem}
      />

      <AuthKeyExpiryField
        label="Expires"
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
          {pending ? "Creating…" : "Create auth key"}
        </Button>
      </DialogFooter>
    </form>
  );
};
