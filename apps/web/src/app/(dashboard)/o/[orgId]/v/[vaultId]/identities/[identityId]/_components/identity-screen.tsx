"use client";

import { useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Pause, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@onecli/ui/components/badge";
import { Button } from "@onecli/ui/components/button";
import { useVaultSessions } from "@/hooks/use-agent-sessions";
import {
  useAuthKeys,
  useChangeIdentity,
  useIdentity,
} from "@/hooks/use-identities";
import { vaultPath } from "@/lib/navigation";
import { DeleteIdentityDialog } from "@/lib/screens/identities/delete-identity-dialog";
import {
  PAUSED_NOTE,
  UNUSED_AFTER_DAYS,
  changeIdentityProblem,
  isUnused,
  madeByLabel,
} from "@/lib/screens/identities/identity-words";
import { PauseIdentityDialog } from "@/lib/screens/identities/pause-identity-dialog";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import {
  dayOf,
  lastUsed,
  momentOf,
  sessionPlaceFrom,
} from "@/lib/screens/sessions/session-words";
import { IdentityAuthKeys } from "./identity-auth-keys";
import { IdentityScreenSkeleton } from "./identity-screen-skeleton";
import { IdentitySessions } from "./identity-sessions";
import { IdentityTextEditor } from "./identity-text-editor";

export interface IdentityScreenProps {
  orgId: string;
  /** The vault the address names. An identity of another vault, and a
   *  person's computer, are not on this page. */
  vaultId: string;
  identityId: string;
}

/**
 * One identity of a vault: its name and description (changed in place),
 * whether it is paused, who made it and when it was last used, then its
 * auth keys and the agent sessions it started. Whoever the API lets
 * change it (`canChange`) pauses, turns on and deletes it. An identity the
 * API will not answer for is "Not found", whichever.
 */
export const IdentityScreen = ({
  orgId,
  vaultId,
  identityId,
}: IdentityScreenProps) => {
  const router = useRouter();
  const identity = useIdentity(identityId);
  // The two sections' first reads need only the address, so they start
  // beside the identity's and not after it: a reload, a pasted address and
  // a "Started by" link open the page cold. The sections read the same
  // keys, so each is asked for once: the place is read here, once, and
  // handed to the sessions section.
  const place = sessionPlaceFrom(useSearchParams());
  useAuthKeys(identityId);
  useVaultSessions(vaultId, place.state, place.q, place.cursor, identityId);
  const turnOn = useChangeIdentity();
  // The facts are judged against the time the page was opened.
  const [now] = useState(() => Date.now());
  const [acting, setActing] = useState<"pause" | "delete" | null>(null);
  // Deleted here, and the list is opening: nothing of it is drawn, or
  // asked for, meanwhile.
  const [gone, setGone] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const act =
    (what: NonNullable<typeof acting>) =>
    (event: React.MouseEvent<HTMLElement>) => {
      opener.current = event.currentTarget;
      setActing(what);
    };
  // Focus goes back to the button that opened the dialog, while it is
  // there: a pause replaces Pause with Turn on.
  const focusBack = (event: Event) => {
    if (!opener.current?.isConnected) return;
    event.preventDefault();
    opener.current.focus();
  };
  const closeOn = (what: NonNullable<typeof acting>) => (open: boolean) => {
    if (!open && acting === what) setActing(null);
  };

  if (gone || identity.isPending) return <IdentityScreenSkeleton />;
  if (identity.isError)
    return isNotYours(identity.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this identity"
        requestId={requestIdOf(identity.error)}
        onRetry={() => void identity.refetch()}
        retrying={identity.isFetching}
      />
    );

  const it = identity.data;
  // An identity never changes vault, and a computer belongs to no vault,
  // so an address that names another was typed by hand: no such page.
  if (it.vaultId !== vaultId) return <ScreenNotFound />;
  const listHref = vaultPath(orgId, vaultId, "identities");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[{ label: "Identities", href: listHref }, { label: it.name }]}
        />
        <div className="flex flex-wrap items-start justify-between gap-4">
          {/* 18rem before it gives way: on a phone the buttons go under
              the name, which then has the whole row and breaks at words. */}
          <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              <IdentityTextEditor identity={it} field="name" />
              <Badge variant={it.paused ? "ask" : "allow"} className="shrink-0">
                {it.paused ? "Paused" : "On"}
              </Badge>
              {isUnused(it, now) ? (
                <Badge variant="outline" className="shrink-0">
                  Unused for {UNUSED_AFTER_DAYS} days
                </Badge>
              ) : null}
            </div>
            <IdentityTextEditor identity={it} field="description" />
            {it.paused ? <p className="text-sm">{PAUSED_NOTE}</p> : null}
            <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="break-words">
                Made by {madeByLabel(it)} on{" "}
                <time dateTime={it.createdAt}>{dayOf(it.createdAt)}</time>
              </span>
              <span className="break-words">
                {it.lastUsedAt ? (
                  <>
                    Last used{" "}
                    <time
                      dateTime={it.lastUsedAt}
                      title={momentOf(it.lastUsedAt)}
                    >
                      {lastUsed(it, now)}
                    </time>
                  </>
                ) : (
                  lastUsed(it, now)
                )}
              </span>
            </p>
          </div>
          {it.canChange ? (
            <div className="flex shrink-0 items-center gap-2">
              {it.paused ? (
                <Button
                  variant="outline"
                  loading={turnOn.isPending}
                  onClick={() =>
                    // No dialog asks first, so a refusal has no dialog to
                    // show in.
                    turnOn.mutate(
                      { identity: it, change: { paused: false } },
                      {
                        onError: (error) =>
                          toast.error(changeIdentityProblem(error, it).message),
                      },
                    )
                  }
                >
                  {turnOn.isPending ? null : <Play aria-hidden="true" />}
                  {turnOn.isPending ? "Turning on…" : "Turn on"}
                </Button>
              ) : (
                <Button variant="outline" onClick={act("pause")}>
                  <Pause aria-hidden="true" />
                  Pause
                </Button>
              )}
              <Button
                variant="outline"
                className="text-destructive-foreground"
                onClick={act("delete")}
              >
                <Trash2 aria-hidden="true" />
                Delete
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      <IdentityAuthKeys identity={it} />
      <IdentitySessions
        orgId={orgId}
        identity={it}
        vaultId={vaultId}
        place={place}
      />

      <PauseIdentityDialog
        identity={it}
        open={acting === "pause"}
        onOpenChange={closeOn("pause")}
        onCloseAutoFocus={focusBack}
      />
      <DeleteIdentityDialog
        identity={it}
        open={acting === "delete"}
        onOpenChange={closeOn("delete")}
        onCloseAutoFocus={focusBack}
        // Its page is gone with it: back to the list, with no way Back.
        onDeleted={() => {
          setGone(true);
          router.replace(listHref);
        }}
      />
    </div>
  );
};
