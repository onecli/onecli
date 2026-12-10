"use client";

import { useId, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useAuthKeys } from "@/hooks/use-identities";
import type { AuthKey, Identity } from "@/lib/api/v2-identities";
import { AuthKeysTable } from "@/lib/screens/identities/auth-keys-table";
import { IDENTITY_SECTION_WORDS } from "@/lib/screens/identities/identity-words";
import { NewAuthKeyDialog } from "@/lib/screens/identities/new-auth-key-dialog";
import { RevokeAuthKeyDialog } from "@/lib/screens/identities/revoke-auth-key-dialog";
import { ShowMore } from "@/lib/components/show-more";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";

export interface IdentityAuthKeysProps {
  identity: Pick<Identity, "id" | "name" | "canChange">;
}

/**
 * An identity's auth keys: the ones that are not revoked, newest first.
 * Whoever may change the identity makes one more and revokes one. Two may
 * be live together, which is how a key is replaced with no gap.
 */
export const IdentityAuthKeys = ({ identity }: IdentityAuthKeysProps) => {
  const headingId = useId();
  const authKeys = useAuthKeys(identity.id);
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="text-base font-medium">
          {IDENTITY_SECTION_WORDS.authKeys}
        </h2>
        {identity.canChange ? (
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
          title="Could not load this identity's auth keys"
          requestId={requestIdOf(authKeys.error)}
          onRetry={() => void authKeys.refetch()}
          retrying={authKeys.isFetching}
        />
      ) : rows?.length === 0 ? (
        <p className="bg-card text-muted-foreground rounded-lg border p-4 text-sm">
          This identity has no working auth key, so nothing can start an agent
          session with it.
          {identity.canChange ? " Make one with New auth key." : null}
        </p>
      ) : (
        <AuthKeysTable
          authKeys={rows}
          canRevoke={identity.canChange}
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

      {identity.canChange ? (
        <>
          <NewAuthKeyDialog
            identity={identity}
            open={creating}
            onOpenChange={setCreating}
            onCloseAutoFocus={(event) => {
              if (!newKey.current) return;
              event.preventDefault();
              newKey.current.focus();
            }}
          />
          <RevokeAuthKeyDialog
            identityId={identity.id}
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
