"use client";

import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { CopyField } from "@/lib/components/copy-field";

export interface CreatedKeyProps {
  /** The key itself. It is drawn here and kept nowhere by this component. */
  token: string;
  onDone: () => void;
}

/** "Copy your key now": the one time a key is on screen. */
export const CreatedKey = ({ token, onDone }: CreatedKeyProps) => (
  <div className="flex flex-col gap-5">
    <CopyField
      value={token}
      label="Your new API key"
      hint={(copied) =>
        copied
          ? "Copied. Store it somewhere safe: it cannot be shown again."
          : "Store it somewhere safe. It cannot be shown again."
      }
    />
    <DialogFooter>
      <Button type="button" onClick={onDone}>
        Done
      </Button>
    </DialogFooter>
  </div>
);
