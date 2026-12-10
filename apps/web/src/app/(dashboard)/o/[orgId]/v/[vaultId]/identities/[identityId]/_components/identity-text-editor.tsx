"use client";

import { useChangeIdentity } from "@/hooks/use-identities";
import type { Identity } from "@/lib/api/v2-identities";
import { InlineTextEditor } from "@/lib/components/inline-text-editor";
import {
  IDENTITY_DESCRIPTION_MAX,
  IDENTITY_NAME_MAX,
  changeIdentityProblem,
  identityDescriptionProblem,
  identityNameProblem,
} from "@/lib/screens/identities/identity-words";

export interface IdentityTextEditorProps {
  identity: Pick<
    Identity,
    "id" | "kind" | "name" | "description" | "canChange"
  >;
  /** Which of its two texts this edits. */
  field: "name" | "description";
}

/**
 * An identity's name (the page's title) or its description, changed where
 * it is drawn by whoever may change the identity. An empty description is
 * saved as none.
 */
export const IdentityTextEditor = ({
  identity,
  field,
}: IdentityTextEditorProps) => {
  const save = useChangeIdentity();
  const problem = save.isError
    ? changeIdentityProblem(save.error, identity)
    : null;
  const shared = {
    canEdit: identity.canChange,
    pending: save.isPending,
    problem,
    onReset: save.reset,
  };

  if (field === "name")
    return (
      <InlineTextEditor
        {...shared}
        value={identity.name}
        heading={identity.name}
        editLabel={`Rename ${identity.name}`}
        fieldLabel="Identity name"
        saveLabel="Save name"
        maxLength={IDENTITY_NAME_MAX}
        problemOf={identityNameProblem}
        onSave={(name) => save.mutateAsync({ identity, change: { name } })}
      >
        <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
          {identity.name}
        </h1>
      </InlineTextEditor>
    );

  // Nothing to show and nothing to do: the line is left out.
  if (!identity.description && !identity.canChange) return null;
  return (
    <InlineTextEditor
      {...shared}
      value={identity.description ?? ""}
      editLabel={
        identity.description ? "Change description" : "Add a description"
      }
      fieldLabel="Description"
      saveLabel="Save description"
      maxLength={IDENTITY_DESCRIPTION_MAX}
      placeholder="What it is for"
      problemOf={identityDescriptionProblem}
      onSave={(description) =>
        save.mutateAsync({
          identity,
          change: { description: description === "" ? null : description },
        })
      }
    >
      <p className="min-w-0 text-sm break-words">
        {identity.description ?? (
          <span className="text-muted-foreground">No description</span>
        )}
      </p>
    </InlineTextEditor>
  );
};
