"use client";

import { useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@onecli/ui/components/dialog";
import { SOURCE_PROVIDER_UI } from "./source-provider-ui";
import { sourceName, type SourceProviderId } from "./source-providers";

export interface ConnectSourceDialogProps {
  vaultId: string;
  provider: SourceProviderId;
  /** Connected already: the form replaces the connection. */
  reconnect: boolean;
  /** The button that opens it. The keyboard goes back to it on close. */
  children: React.ReactElement;
}

/**
 * "Connect 1Password", or "Reconnect 1Password" for one that is connected:
 * the provider's own connect form in a dialog. It closes when the API
 * takes the connection, and what was typed goes with it. While the API
 * has not answered, nothing closes it (Escape, a press outside, Close): a
 * reconnect left running behind a closed dialog could land after a
 * disconnect and bring the connection back.
 */
export const ConnectSourceDialog = ({
  vaultId,
  provider,
  reconnect,
  children,
}: ConnectSourceDialogProps) => {
  const [open, setOpen] = useState(false);
  // Set by the form as it sends, before any render: an Escape pressed the
  // same instant as Connect still finds it.
  const connecting = useRef(false);
  const { ConnectForm } = SOURCE_PROVIDER_UI[provider];
  const name = sourceName(provider);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && connecting.current) return;
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {reconnect ? `Reconnect ${name}` : `Connect ${name}`}
          </DialogTitle>
          {reconnect ? (
            <DialogDescription>
              Replaces the current connection. Keys keep their items.
            </DialogDescription>
          ) : (
            <DialogDescription className="sr-only">
              Connect {name} to this vault.
            </DialogDescription>
          )}
        </DialogHeader>
        {/* Drawn while open only: what was typed goes when it closes. */}
        {open ? (
          <ConnectForm
            vaultId={vaultId}
            onPendingChange={(pending) => {
              connecting.current = pending;
            }}
            onConnected={() => setOpen(false)}
            onCancel={() => setOpen(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
};
