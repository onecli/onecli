"use client";

import { Check, Copy } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@onecli/ui/components/input-group";
import { Label } from "@onecli/ui/components/label";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";

export interface CallbackUrlProps {
  id: string;
  /** The URL to paste into the OAuth app. Not a secret. */
  url: string;
  /** Whose OAuth app it goes into: "GitHub", or "Google" for a group. */
  owner: string;
}

/**
 * The callback URL of an OAuth app, read only, with "Copy". The field
 * selects itself on focus, so it can be copied by hand where the browser
 * will not copy for us.
 */
export const CallbackUrl = ({ id, url, owner }: CallbackUrlProps) => {
  const { copied, copy } = useCopyToClipboard();
  const hintId = `${id}-hint`;
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>Callback URL</Label>
      <InputGroup>
        <InputGroupInput
          id={id}
          readOnly
          value={url}
          aria-describedby={hintId}
          className="font-mono text-xs"
          autoComplete="off"
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            aria-label="Copy the callback URL"
            onClick={() => void copy(url)}
          >
            {copied ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
      <p id={hintId} className="text-muted-foreground text-xs">
        Paste this into your {owner} OAuth app.
      </p>
    </div>
  );
};
