"use client";

import { useId, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useAuthKeys } from "@/hooks/use-machines";
import type { AuthKey, Machine } from "@/lib/api/v2-machines";
import { AuthKeysTable } from "@/lib/screens/machines/auth-keys-table";
import { MACHINE_SECTION_WORDS } from "@/lib/screens/machines/machine-words";
import { NewAuthKeyDialog } from "@/lib/screens/machines/new-auth-key-dialog";
import { RevokeAuthKeyDialog } from "@/lib/screens/machines/revoke-auth-key-dialog";
import { ShowMore } from "@/lib/components/show-more";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";

export interface MachineAuthKeysProps {
  machine: Pick<Machine, "id" | "name" | "canChange">;
}

/**
 * A machine's auth keys: the ones that are not revoked, newest first.
 * Whoever may change the machine makes one more and revokes one. Two may
 * be live together, which is how a key is replaced with no gap.
 */
export const MachineAuthKeys = ({ machine }: MachineAuthKeysProps) => {
  const headingId = useId();
  const authKeys = useAuthKeys(machine.id);
  // The rows are judged against the time the list was opened.
  const [now] = useState(() => Date.now());
  const [creating, setCreating] = useState(false);
  // The key a dialog is about stays while the dialog fades out.
  const [revoking, setRevoking] = useState<AuthKey | null>(null);
  const [revokeOpen, setRevokeOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const newKey = useRef<HTMLButtonElement>(null);
  const rows = authKeys.data?.pages.flatMap((page) => page.data);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      {/* As tall as New auth key where it is not drawn, so the table lands
          where the loading screen drew it for whoever reads the page. */}
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-base font-medium">
          {MACHINE_SECTION_WORDS.authKeys}
        </h2>
        {machine.canChange ? (
          <Button
            ref={newKey}
            variant="outline"
            size="sm"
            onClick={() => setCreating(true)}
          >
            <Plus aria-hidden="true" />
            New auth key
          </Button>
        ) : null}
      </div>

      {authKeys.isError && rows === undefined ? (
        <ScreenError
          title="Could not load this machine's auth keys"
          requestId={requestIdOf(authKeys.error)}
          onRetry={() => void authKeys.refetch()}
          retrying={authKeys.isFetching}
        />
      ) : rows?.length === 0 ? (
        <p className="bg-card text-muted-foreground rounded-lg border p-4 text-sm">
          This machine has no working auth key, so nothing can start an agent
          session with it.
          {machine.canChange ? " Make one with New auth key." : null}
        </p>
      ) : (
        <AuthKeysTable
          authKeys={rows}
          canRevoke={machine.canChange}
          now={now}
          onRevoke={(authKey, from) => {
            opener.current = from;
            setRevoking(authKey);
            setRevokeOpen(true);
          }}
        />
      )}

      <ShowMore
        noun="auth keys"
        hasMore={authKeys.hasNextPage}
        loading={authKeys.isFetchingNextPage}
        failed={authKeys.isFetchNextPageError}
        onMore={() => void authKeys.fetchNextPage()}
      />

      {machine.canChange ? (
        <>
          <NewAuthKeyDialog
            machine={machine}
            open={creating}
            onOpenChange={setCreating}
            onCloseAutoFocus={(event) => {
              if (!newKey.current) return;
              event.preventDefault();
              newKey.current.focus();
            }}
          />
          <RevokeAuthKeyDialog
            machineId={machine.id}
            authKey={revoking}
            open={revokeOpen}
            onOpenChange={setRevokeOpen}
            onCloseAutoFocus={(event) => {
              // The row is gone once its key was revoked: the keyboard
              // goes to New auth key instead of nowhere.
              const to = opener.current?.isConnected
                ? opener.current
                : newKey.current;
              if (!to) return;
              event.preventDefault();
              to.focus();
            }}
          />
        </>
      ) : null}
    </section>
  );
};
