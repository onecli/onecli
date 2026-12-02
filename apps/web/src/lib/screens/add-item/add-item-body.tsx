"use client";

import { useCallback, useId, useState } from "react";
import { DialogHeader, DialogTitle } from "@onecli/ui/components/dialog";
import { useCreateItem, useItemAdded } from "@/hooks/use-items";
import type { App } from "@/lib/api/v2-apps";
import type { Item, NewKey } from "@/lib/api/v2-items";
import { openConnectPopup } from "@/lib/connect-popup";
import {
  VaultPicker,
  type PickedVault,
} from "@/lib/screens/items/vault-picker";
import { AddItemChoices } from "./add-item-choices";
import { addItemProblem } from "./add-item-words";
import { ConnectAppStep, vaultDestination } from "./connect-app-step";
import type { OwnAppLink } from "./own-app-links";
import { useAddAttempt } from "./use-add-attempt";

export interface AddItemBodyProps {
  /** The vault the dialog starts on: the one the person is looking at. */
  vault: PickedVault;
  /** Asks to close. Refused while a call runs. */
  close: () => void;
  /** The item is in the vault: closes, whatever a call said before. */
  done: () => void;
  /** Says a call is running, so the dialog does not close under it. */
  onBusy: (busy: boolean) => void;
  /** The settings page of an app's OAuth app, for a person who may see it. */
  ownAppLink?: (appId: string) => OwnAppLink | null;
}

/**
 * What is inside "Add to [vault]". It is mounted only while the dialog is
 * open, so each opening starts empty and a typed key is gone on close.
 */
export const AddItemBody = ({
  vault,
  close,
  done,
  onBusy,
  ownAppLink,
}: AddItemBodyProps) => {
  const createItem = useCreateItem();
  const send = useAddAttempt(onBusy);
  const [target, setTarget] = useState<PickedVault>(vault);
  const [app, setApp] = useState<{ app: App; window: Window | null } | null>(
    null,
  );
  const pickerLabel = useId();

  const pending = createItem.isPending;
  const problem = createItem.isError ? addItemProblem(createItem.error) : null;
  const forget = () => {
    if (createItem.isError) createItem.reset();
  };

  const add = (key: NewKey) =>
    void send([target.id, key], (idempotencyKey) =>
      createItem.mutateAsync({
        vaultId: target.id,
        vaultName: target.name,
        key,
        idempotencyKey,
      }),
    ).then((item) => {
      if (!item) return;
      // It holds the key that was sent. It is not needed any more.
      createItem.reset();
      done();
    });

  // An app connect ends like a key add or a sign-in: the same toast and
  // the same cache work. Stable, as the step calls it from an effect.
  const added = useItemAdded();
  const connected = useCallback(
    (item: Item) => {
      void added(item, target.name);
      done();
    },
    [added, target.name, done],
  );

  const destination = vaultDestination(target);

  return (
    <>
      <DialogHeader>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pr-8">
          <DialogTitle>
            {/* The picker is named by these words, and so is the dialog.
                The space sits outside the hidden words, or the name
                reads "Add toa vault". */}
            <span id={pickerLabel}>
              Add to <span className="sr-only">a vault</span>
            </span>
          </DialogTitle>
          <div className="w-56 max-w-full">
            <VaultPicker
              labelledBy={pickerLabel}
              value={target}
              onChange={(next) => {
                setTarget(next);
                forget();
              }}
              // The item is on its way to its vault.
              disabled={pending || app !== null}
            />
          </div>
        </div>
      </DialogHeader>

      {app ? (
        <ConnectAppStep
          app={app.app}
          window={app.window}
          destination={destination}
          onBack={() => setApp(null)}
          onConnected={connected}
          onBusy={onBusy}
          ownApp={ownAppLink?.(app.app.id)}
        />
      ) : (
        <AddItemChoices
          vaultId={target.id}
          pending={pending}
          problem={problem}
          // Opened in this press, so the browser lets it through.
          onConnectApp={(picked) =>
            setApp({
              app: picked,
              window: openConnectPopup(picked.id, destination.scope),
            })
          }
          onAddKey={add}
          onEdit={forget}
          onCancel={close}
          ownAppLink={ownAppLink}
          signIn={{ vault: target, onSignedIn: done, onBusy }}
        />
      )}
    </>
  );
};
