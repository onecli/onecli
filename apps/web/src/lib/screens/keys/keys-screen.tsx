"use client";

import { useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { useApiKeys } from "@/hooks/use-keys";
import type { Key } from "@/lib/api/v2-keys";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { takeKeyDraft } from "./key-draft";
import { KeysEmpty } from "./keys-empty";
import { KeysTable } from "./keys-table";
import { NewKeyDialog } from "./new-key-dialog";
import type { NewKeyDraft } from "./new-key-form";
import { OwnComputers } from "./own-computers";
import { RevokeKeyDialog } from "./revoke-key-dialog";

export interface KeysScreenProps {
  orgId: string;
  /** True when this sign-in has a password the server can check. */
  canCheckPassword: boolean;
  /** Signs the person out, so they can sign in again. */
  onSignInAgain: () => void;
}

/**
 * The person's own API keys in one organization: the list, "New key" and
 * "Revoke", then their computers. A draft kept over a sign-in opens "New
 * key" again with its values in place.
 */
export const KeysScreen = ({
  orgId,
  canCheckPassword,
  onSignInAgain,
}: KeysScreenProps) => {
  const keys = useApiKeys();
  // Read once, as the screen mounts: reading removes it from the tab.
  const [parked] = useState<NewKeyDraft | null>(() => takeKeyDraft(orgId));
  const [newOpen, setNewOpen] = useState(parked !== null);
  const [revoking, setRevoking] = useState<Key | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  // The rows are judged against the time the screen was opened.
  const [now] = useState(() => Date.now());

  // "Revoke" opens from a row. When its dialog closes, the keyboard goes
  // back to that row's button, or to "New key" when the row is gone.
  const opener = useRef<HTMLElement | null>(null);
  const newKeyButton = useRef<HTMLButtonElement>(null);
  const returnFocus = (event: Event) => {
    event.preventDefault();
    const row = opener.current;
    (row?.isConnected ? row : newKeyButton.current)?.focus();
  };

  const rows = keys.data?.pages.flatMap((page) => page.data);
  // A failed first read is the screen's error. A failed "Show more" keeps
  // the rows and says so under them.
  const failedFirst = keys.isError && rows === undefined;

  return (
    <div className="flex flex-col gap-6">
      <SettingsLine
        action={
          <Button
            ref={newKeyButton}
            variant="brand"
            onClick={() => setNewOpen(true)}
          >
            <Plus aria-hidden="true" />
            New key
          </Button>
        }
      >
        Call the OneCLI API from your own code or scripts. A key acts as you, in
        the vaults you can use.
      </SettingsLine>

      {failedFirst ? (
        <ScreenError
          title="Could not load your API keys"
          requestId={requestIdOf(keys.error)}
          onRetry={() => void keys.refetch()}
          retrying={keys.isFetching}
        />
      ) : rows?.length === 0 ? (
        <KeysEmpty onNewKey={() => setNewOpen(true)} />
      ) : (
        <>
          <KeysTable
            keys={rows}
            now={now}
            onRevoke={(key, from) => {
              opener.current = from;
              setRevoking(key);
              setRevokeOpen(true);
            }}
          />
          {rows !== undefined ? (
            <p className="text-muted-foreground text-sm">
              A key is shown once, when it is made. Lost it? Make a new one and
              revoke the old one.
            </p>
          ) : null}
          {keys.isFetchNextPageError ? (
            <p role="alert" className="text-destructive text-sm">
              Could not load more keys. Try again.
            </p>
          ) : null}
          {keys.hasNextPage ? (
            <div>
              <Button
                variant="outline"
                loading={keys.isFetchingNextPage}
                onClick={() => void keys.fetchNextPage()}
              >
                {keys.isFetchingNextPage ? "Loading…" : "Show more"}
              </Button>
            </div>
          ) : null}
        </>
      )}

      <OwnComputers />

      <NewKeyDialog
        orgId={orgId}
        open={newOpen}
        onOpenChange={setNewOpen}
        initialDraft={parked ?? undefined}
        canCheckPassword={canCheckPassword}
        onSignInAgain={onSignInAgain}
      />
      <RevokeKeyDialog
        apiKey={revoking}
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        onCloseAutoFocus={returnFocus}
      />
    </div>
  );
};
