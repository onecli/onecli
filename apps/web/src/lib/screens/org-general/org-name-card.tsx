"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useRenameOrg } from "@/hooks/use-org-general";
import { ORG_NAME_LINE } from "./org-general-words";

export interface OrgNameCardProps {
  orgId: string;
  name: string;
  /** Only the owner may rename. Admins see the name, not the field. */
  canRename: boolean;
}

const NAME_MAX = 255;

/** The organization's name, and its id to copy into a support request. */
export const OrgNameCard = ({ orgId, name, canRename }: OrgNameCardProps) => {
  const [draft, setDraft] = useState(name);
  const rename = useRenameOrg(orgId);
  const fieldId = useId();
  const errorId = useId();
  const trimmed = draft.trim();
  const invalid =
    trimmed.length === 0 || trimmed.length > NAME_MAX
      ? `A name is 1 to ${NAME_MAX} characters.`
      : null;
  const changed = trimmed !== name;
  const error = rename.isError ? rename.error.message : null;

  return (
    <section
      aria-labelledby={`${fieldId}-title`}
      className="bg-card rounded-lg border"
    >
      <form
        noValidate
        className="flex flex-col gap-4 p-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canRename || invalid || !changed || rename.isPending) return;
          rename.mutate(trimmed);
        }}
      >
        <div className="flex flex-col gap-1">
          <h2 id={`${fieldId}-title`} className="text-sm font-medium">
            Name
          </h2>
          <p className="text-muted-foreground text-sm">
            {canRename
              ? ORG_NAME_LINE
              : "Only the owner can rename the organization."}
          </p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor={fieldId}>Organization name</Label>
          <Input
            id={fieldId}
            value={draft}
            maxLength={NAME_MAX}
            readOnly={!canRename}
            aria-invalid={changed && invalid ? true : undefined}
            aria-describedby={
              error || (changed && invalid) ? errorId : undefined
            }
            onChange={(event) => {
              setDraft(event.target.value);
              if (rename.isError) rename.reset();
            }}
          />
          {error || (changed && invalid) ? (
            <p id={errorId} role="alert" className="text-destructive text-sm">
              {error ?? invalid}
            </p>
          ) : null}
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${fieldId}-id`}>Organization ID</Label>
          <Input
            id={`${fieldId}-id`}
            value={orgId}
            readOnly
            className="text-muted-foreground font-mono"
          />
        </div>
        {canRename ? (
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={!changed || rename.isPending}
              onClick={() => {
                setDraft(name);
                rename.reset();
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="brand"
              loading={rename.isPending}
              disabled={!changed || invalid !== null || rename.isPending}
            >
              {rename.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        ) : null}
      </form>
    </section>
  );
};
