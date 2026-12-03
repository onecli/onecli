"use client";

import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface CreatedKeyProps {
  /** The key itself. It is drawn here and kept nowhere by this component. */
  token: string;
  onDone: () => void;
}

/**
 * "Copy your key now": the one time a key is on screen. The field is read
 * only and selects itself on focus, so the key can be copied by hand where
 * the browser will not copy for us.
 */
export const CreatedKey = ({ token, onDone }: CreatedKeyProps) => {
  const { copied, copy } = useCopyToClipboard();
  return (
    <div className="flex flex-col gap-5">
      <InputGroup>
        <InputGroupInput
          readOnly
          value={token}
          aria-label="Your new API key"
          className="font-mono text-xs"
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton onClick={() => void copy(token)}>
            {copied ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <p className="text-muted-foreground text-sm" aria-live="polite">
        {copied
          ? "Copied. Store it somewhere safe: it cannot be shown again."
          : "Store it somewhere safe. It cannot be shown again."}
      </p>
      <DialogFooter>
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
};
