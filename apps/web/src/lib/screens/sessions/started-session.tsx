"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { API_ORIGIN } from "@/lib/api-fetch";
import { CopyField } from "@/lib/components/copy-field";
import {
  SETUP_STEP,
  TOKEN_PLACES,
  isTokenPlace,
  tokenLine,
  type TokenPlace,
} from "./session-token-words";

export interface StartedSessionProps {
  /** The session's token. It is drawn here and kept nowhere by this
   *  component: closing the dialog drops it. */
  token: string;
  onDone: () => void;
}

/**
 * "Copy the token now": the one time a session's token is on screen, with
 * the two ways to hand it to an agent. Each Copy writes only its own
 * field: the token, the one line, or the setup command that follows the
 * variables. The line names
 * this deployment's API beside the token: the CLI sends a token that comes
 * with no API named to the hosted API. Nothing here is a link, and nothing
 * is asked of any server.
 */
export const StartedSession = ({ token, onDone }: StartedSessionProps) => {
  const placeLabel = useId();
  const [place, setPlace] = useState<TokenPlace>("variable");
  const words = TOKEN_PLACES[place];
  // The API the dashboard itself calls: the deployment's, whatever host
  // this page is on.
  const line = tokenLine(place, token, API_ORIGIN);

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col gap-2">
        <CopyField
          value={token}
          label="The session's token"
          hint={(copied) =>
            copied
              ? "Copied. It is not shown again."
              : "Whoever holds it can use this session's services until it ends."
          }
        />
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        <span id={placeLabel} className="text-sm font-medium">
          Where the agent runs
        </span>
        <ToggleGroup
          type="single"
          variant="segmented"
          aria-labelledby={placeLabel}
          value={place}
          onValueChange={(next) => {
            if (isTokenPlace(next)) setPlace(next);
          }}
          className="w-full"
        >
          {Object.entries(TOKEN_PLACES).map(([value, { label }]) => (
            <ToggleGroupItem
              key={value}
              value={value}
              // On a phone the two choices do not fit on a line each:
              // their words wrap inside their half, and it grows.
              className="flex-1 max-sm:h-auto max-sm:min-h-8 max-sm:px-2 max-sm:py-1 max-sm:whitespace-normal"
            >
              {label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <CopyField
          value={line}
          label={words.fieldLabel}
          copyLabel={words.copyLabel}
        />
        <p className="text-muted-foreground text-sm">{words.line}</p>
      </div>

      {place === "variable" && (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm">{SETUP_STEP.line}</p>
          <CopyField
            value={SETUP_STEP.command}
            label={SETUP_STEP.fieldLabel}
            copyLabel={SETUP_STEP.copyLabel}
          />
        </div>
      )}

      <p className="text-muted-foreground text-sm">
        On your own computer you need no token:{" "}
        <code className="text-foreground font-mono text-xs" translate="no">
          onecli run -- claude
        </code>
      </p>

      <DialogFooter>
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </div>
  );
};
