"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import type { PickedVault } from "@/lib/screens/items/vault-picker";
import { NewAgentPrompt } from "./new-agent-prompt";

export interface NewAgentPromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The vault picked first, when the dialog opens from one. */
  vault?: PickedVault;
}

/**
 * Connect an agent: a prompt the person pastes to their signed-in agent,
 * which connects the new one. Its body mounts with the content, so a
 * closed dialog forgets the last vault, place, name and wait.
 */
export const NewAgentPromptDialog = ({
  open,
  onOpenChange,
  vault,
}: NewAgentPromptDialogProps) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sm:max-w-xl">
      <DialogHeader>
        <DialogTitle>Connect an agent</DialogTitle>
        <DialogDescription>
          Say which vault and where it runs. Your agent does the rest.
        </DialogDescription>
      </DialogHeader>
      <NewAgentPrompt vault={vault} onDone={() => onOpenChange(false)} />
    </DialogContent>
  </Dialog>
);
