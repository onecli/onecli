"use client";

import { useChangeMachine } from "@/hooks/use-machines";
import type { Machine } from "@/lib/api/v2-machines";
import { InlineTextEditor } from "@/lib/components/inline-text-editor";
import {
  MACHINE_DESCRIPTION_MAX,
  MACHINE_NAME_MAX,
  changeMachineProblem,
  machineDescriptionProblem,
  machineNameProblem,
} from "@/lib/screens/machines/machine-words";

export interface MachineTextEditorProps {
  machine: Pick<Machine, "id" | "name" | "description" | "canChange">;
  /** Which of its two texts this edits. */
  field: "name" | "description";
}

/**
 * A machine's name (the page's title) or its description, changed where
 * it is drawn by whoever may change the machine. An empty description is
 * saved as none.
 */
export const MachineTextEditor = ({
  machine,
  field,
}: MachineTextEditorProps) => {
  const save = useChangeMachine();
  const problem = save.isError ? changeMachineProblem(save.error) : null;
  const shared = {
    canEdit: machine.canChange,
    pending: save.isPending,
    problem,
    onReset: save.reset,
  };

  if (field === "name")
    return (
      <InlineTextEditor
        {...shared}
        value={machine.name}
        heading={machine.name}
        editLabel={`Rename ${machine.name}`}
        fieldLabel="Machine name"
        saveLabel="Save name"
        maxLength={MACHINE_NAME_MAX}
        problemOf={machineNameProblem}
        onSave={(name) =>
          save.mutateAsync({ machineId: machine.id, change: { name } })
        }
      >
        <h1 className="min-w-0 text-xl font-semibold tracking-tight break-words">
          {machine.name}
        </h1>
      </InlineTextEditor>
    );

  // Nothing to show and nothing to do: the line is left out.
  if (!machine.description && !machine.canChange) return null;
  return (
    <InlineTextEditor
      {...shared}
      value={machine.description ?? ""}
      editLabel={
        machine.description ? "Change description" : "Add a description"
      }
      fieldLabel="Description"
      saveLabel="Save description"
      maxLength={MACHINE_DESCRIPTION_MAX}
      placeholder="What it is for"
      problemOf={machineDescriptionProblem}
      onSave={(description) =>
        save.mutateAsync({
          machineId: machine.id,
          change: { description: description === "" ? null : description },
        })
      }
    >
      <p className="min-w-0 text-sm break-words">
        {machine.description ?? (
          <span className="text-muted-foreground">No description</span>
        )}
      </p>
    </InlineTextEditor>
  );
};
