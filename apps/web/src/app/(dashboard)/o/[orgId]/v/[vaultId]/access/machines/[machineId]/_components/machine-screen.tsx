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
  useChangeMachine,
  useMachine,
} from "@/hooks/use-machines";
import { accessPath } from "@/lib/navigation";
import { DeleteMachineDialog } from "@/lib/screens/machines/delete-machine-dialog";
import { MachineTile } from "@/lib/screens/machines/machine-tile";
import {
  PAUSED_NOTE,
  UNUSED_AFTER_DAYS,
  changeMachineProblem,
  isUnused,
  madeByLabel,
} from "@/lib/screens/machines/machine-words";
import { PauseMachineDialog } from "@/lib/screens/machines/pause-machine-dialog";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { ScreenTrail } from "@/lib/screens/screen-trail";
import {
  dayOf,
  lastUsed,
  momentOf,
  sessionPlaceFrom,
  sessionStatusOf,
} from "@/lib/screens/sessions/session-words";
import { MachineAuthKeys } from "./machine-auth-keys";
import { MachineScreenSkeleton } from "./machine-screen-skeleton";
import { MachineSessions } from "./machine-sessions";
import { MachineTextEditor } from "./machine-text-editor";

export interface MachineScreenProps {
  orgId: string;
  /** The vault the address names. A machine of another vault is not on
   *  this page. */
  vaultId: string;
  machineId: string;
}

/**
 * One machine of a vault: its tile, its name and description (changed in
 * place), whether it is paused, who made it and when it was last used,
 * then its auth keys and the agent sessions it started. Whoever the API
 * lets change it (`canChange`) pauses, turns on and deletes it. A machine
 * the API will not answer for is "Not found", whichever.
 */
export const MachineScreen = ({
  orgId,
  vaultId,
  machineId,
}: MachineScreenProps) => {
  const router = useRouter();
  const machine = useMachine(machineId);
  // The two sections' first reads need only the address, so they start
  // beside the machine's and not after it: a reload, a pasted address and
  // a "Started by" link open the page cold. The sections read the same
  // keys, so each is asked for once: the place is read here, once, and
  // handed to the sessions section.
  const place = sessionPlaceFrom(useSearchParams());
  useAuthKeys(machineId);
  useVaultSessions(
    vaultId,
    sessionStatusOf(place.state),
    place.q,
    place.cursor,
    machineId,
  );
  const turnOn = useChangeMachine();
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

  if (gone || machine.isPending)
    return <MachineScreenSkeleton state={place.state} />;
  if (machine.isError)
    return isNotYours(machine.error) ? (
      <ScreenNotFound />
    ) : (
      <ScreenError
        title="Could not load this machine"
        requestId={requestIdOf(machine.error)}
        onRetry={() => void machine.refetch()}
        retrying={machine.isFetching}
      />
    );

  const it = machine.data;
  // A machine never changes vault, so an address that names another was
  // typed by hand: no such page.
  if (it.vaultId !== vaultId) return <ScreenNotFound />;
  const listHref = accessPath(orgId, vaultId, "machines");

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <ScreenTrail
          steps={[{ label: "Access", href: listHref }, { label: it.name }]}
        />
        <div className="flex flex-wrap items-start justify-between gap-4">
          {/* 18rem before it gives way: on a phone the buttons go under
              the name, which then has the whole row and breaks at words. */}
          <div className="flex min-w-0 flex-1 basis-72 flex-col gap-1.5">
            {/* The tile keeps its place beside the name: only the name and
                its badges wrap. */}
            <div className="flex min-w-0 items-center gap-3">
              <MachineTile id={it.id} className="size-9" />
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                <MachineTextEditor machine={it} field="name" />
                <Badge
                  variant={it.paused ? "ask" : "allow"}
                  className="shrink-0"
                >
                  {it.paused ? "Paused" : "On"}
                </Badge>
                {isUnused(it, now) ? (
                  <Badge variant="outline" className="shrink-0">
                    Unused for {UNUSED_AFTER_DAYS} days
                  </Badge>
                ) : null}
              </div>
            </div>
            <MachineTextEditor machine={it} field="description" />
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
                      { machineId: it.id, change: { paused: false } },
                      {
                        onError: (error) =>
                          toast.error(changeMachineProblem(error).message),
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

      <MachineAuthKeys machine={it} />
      <MachineSessions
        orgId={orgId}
        machine={it}
        vaultId={vaultId}
        place={place}
      />

      <PauseMachineDialog
        machine={it}
        open={acting === "pause"}
        onOpenChange={closeOn("pause")}
        onCloseAutoFocus={focusBack}
      />
      <DeleteMachineDialog
        machine={it}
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
