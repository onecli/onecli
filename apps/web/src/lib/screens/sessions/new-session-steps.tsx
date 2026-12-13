"use client";

import { useId, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useStartSession } from "@/hooks/use-agent-sessions";
import { useApps } from "@/hooks/use-apps";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { useEveryVaultService } from "@/hooks/use-services";
import { useSources } from "@/hooks/use-sources";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { startRefusalWords, startSessionPrompt } from "./new-session-words";
import {
  DEFAULT_SESSION_END,
  sessionEndBody,
  sessionEndDayProblem,
} from "./session-ends";
import { SessionEndsField, type SessionEndDraft } from "./session-ends-field";
import {
  SESSION_NAME_MAX,
  SESSION_NAME_TAKEN,
  isSessionNameTaken,
  sessionNameProblem,
} from "./session-name-rule";
import { canBePicked } from "./session-service-words";
import { SessionServicesField } from "./session-services-field";
import { listableSources, sourceRefusal } from "./session-source-words";
import { StartedSession } from "./started-session";
import { usePickableServices } from "./use-pickable-services";

/** What the dialog's fields start with, from a session that is over. */
export type SessionToRepeat = Pick<AgentSession, "name" | "services">;

export interface NewSessionStepsProps {
  orgId: string;
  vault: { id: string; name: string };
  /** "Start again": the name and the services of a session that is over. */
  repeat?: SessionToRepeat | null;
  /** The services ticked when the dialog opens, by id. */
  preselected?: readonly string[];
  /** The token is on screen: a click beside the dialog must not close it. */
  onTokenShown: (shown: boolean) => void;
  /** A start is on its way: the dialog must not close under it. */
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
}

/**
 * "New agent session", then its token, once. The fields: a name (the
 * server picks one when it is left empty), the services and the paired
 * password managers, and when it ends. Start is off until one of them is
 * ticked.
 *
 * The token lives in this component's state and nowhere else. It is not in
 * the query cache (the mutation hands it over and returns the session
 * without it), not in the URL and not in storage, and it is dropped when
 * the dialog closes: this component mounts with the dialog's content, so
 * every open starts fresh.
 */
export const NewSessionSteps = ({
  orgId,
  vault,
  repeat = null,
  preselected,
  onTokenShown,
  onPendingChange,
  onDone,
}: NewSessionStepsProps) => {
  const nameId = useId();
  const nameErrorId = useId();
  const start = useStartSession();
  const every = useEveryVaultService(vault.id);
  const apps = useApps({ vaultId: vault.id });
  // The vault's own and the shared ones it may use: a start takes either
  // by id.
  const { services, sharedFailed } = usePickableServices(every.data?.services, {
    vaultId: vault.id,
  });
  // The vault's paired password managers: a session reads from one only
  // when it lists it, so each is a row to tick.
  const paired = useSources(vault.id);
  const prompt = useCopyToClipboard();

  const [name, setName] = useState(repeat?.name ?? "");
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [pickedSources, setPickedSources] =
    useState<ReadonlySet<string> | null>(null);
  const [end, setEnd] = useState<SessionEndDraft>({
    choice: DEFAULT_SESSION_END,
    day: "",
  });
  const [checked, setChecked] = useState(false);
  const [token, setToken] = useState<string | null>(null);

  // What is ticked before the person touches the list: the services of the
  // session being started again, or the ones the opener named. Only ids
  // the vault still has: a service deleted since cannot be given.
  const wanted = repeat
    ? repeat.services.map((service) => service.id)
    : (preselected ?? []);
  const live = new Set(
    (services ?? []).filter(canBePicked).map((service) => service.id),
  );
  const selected = picked ?? new Set(wanted.filter((id) => live.has(id)));
  // The password managers a repeated session read from are ticked again,
  // when they are still paired and a session can list them. An upgraded
  // session lists every password manager its vault had, one it cannot be
  // started with among them: that one is left out, or the start would be
  // refused for something the person never ticked. A new session starts
  // with none ticked.
  const listableIds = new Set(
    listableSources(paired.data ?? []).map((source) => source.id),
  );
  const selectedSources = new Set(
    [
      ...(pickedSources ??
        (repeat?.services ?? [])
          .filter((service) => service.kind === "source")
          .map((service) => service.id)),
    ].filter((id) => listableIds.has(id)),
  );
  // The API refused a password manager that was ticked: this list was
  // stale. Its sentence goes at the password managers.
  const sourceProblem = start.isError ? sourceRefusal(start.error) : null;
  // Both lists are read before anything can be ticked or sent: neither
  // grows under a hand, and a start never goes without what was ticked.
  const sourcesRead = paired.data !== undefined || paired.isError;
  const nothingTicked = selected.size === 0 && selectedSources.size === 0;
  // What the old session had and the new one cannot: a service the vault
  // has no more (`gone`), and a shared one that is still there but that no
  // session can be given now (`held`). Two sentences, each true.
  const listed = new Set((services ?? []).map((service) => service.id));
  const lost = repeat
    ? repeat.services.filter(
        (service) => service.kind !== "source" && !live.has(service.id),
      )
    : [];
  const gone = lost.filter((service) => !listed.has(service.id));
  const held = lost.filter((service) => listed.has(service.id));

  // A name a live session already has is the name field's problem, not
  // the dialog's: it shows under the field.
  const nameTaken = start.isError && isSessionNameTaken(start.error);
  const nameProblem = checked
    ? (sessionNameProblem(name, { optional: true }) ??
      (nameTaken ? SESSION_NAME_TAKEN : null))
    : null;
  const dayProblem =
    checked && end.choice === "date" ? sessionEndDayProblem(end.day) : null;

  const submit = () => {
    if (start.isPending || nothingTicked || !sourcesRead) return;
    setChecked(true);
    const ends = sessionEndBody(end.choice, end.day);
    if (sessionNameProblem(name, { optional: true }) || !ends) return;
    onPendingChange(true);
    start
      .mutateAsync({
        session: {
          vaultId: vault.id,
          services: [...selected],
          ...(selectedSources.size > 0 && {
            sourceIds: [...selectedSources],
          }),
          ...(name.trim() && { name: name.trim() }),
          ...ends,
        },
        reveal: (made) => {
          setToken(made);
          onTokenShown(true);
          // The session is started: Done and the X work from here. What
          // the write does after (reading the lists again, telling the
          // gateway) must not hold the dialog shut on its token.
          onPendingChange(false);
        },
      })
      // Shown in the dialog, which stays open. A refused password manager
      // means the list here was stale: it is read again.
      .catch((error: unknown) => {
        if (sourceRefusal(error) !== null) void paired.refetch();
      })
      .finally(() => onPendingChange(false));
  };

  if (token !== null)
    return (
      <>
        <DialogHeader>
          <DialogTitle>Copy the token now</DialogTitle>
          <DialogDescription>
            The session is active. This is the only time its token is shown.
          </DialogDescription>
        </DialogHeader>
        <StartedSession token={token} onDone={onDone} />
      </>
    );

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {repeat ? "Start again" : "New agent session"}
        </DialogTitle>
        <DialogDescription>
          {repeat
            ? `A new session on ${vault.name} with the same services, and a new token. The old session stays ended.`
            : `What an agent runs with: some of ${vault.name}'s services, until a time you choose.`}
        </DialogDescription>
      </DialogHeader>
      {every.isError ? (
        <ScreenError
          title="Could not load this vault's services"
          requestId={requestIdOf(every.error)}
          onRetry={() => void every.refetch()}
          retrying={every.isFetching}
        />
      ) : (
        <form
          noValidate
          className="flex min-w-0 flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor={nameId}>
              Name <span className="text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id={nameId}
              value={name}
              maxLength={SESSION_NAME_MAX}
              autoComplete="off"
              spellCheck={false}
              placeholder="e.g. release-bot"
              disabled={start.isPending}
              aria-invalid={nameProblem !== null}
              aria-describedby={nameProblem ? nameErrorId : undefined}
              onChange={(event) => {
                setName(event.target.value);
                start.reset();
              }}
            />
            {nameProblem ? (
              <p
                id={nameErrorId}
                role="alert"
                className="text-destructive text-sm"
              >
                {nameProblem}
              </p>
            ) : null}
          </div>
          <SessionServicesField
            services={sourcesRead ? services : undefined}
            sources={{
              paired: paired.data ?? [],
              selected: selectedSources,
              failed: paired.isError,
              problem: sourceProblem,
              onChange: (next) => {
                setPickedSources(next);
                start.reset();
              },
            }}
            apps={apps.data}
            selected={selected}
            disabled={start.isPending}
            sharedFailed={sharedFailed}
            serviceHref={(service) =>
              servicePermissionPath(orgId, vault.id, {
                id: service.id,
                shared: service.shared !== undefined,
              })
            }
            onChange={(next) => {
              setPicked(next);
              start.reset();
            }}
          />
          {gone.length > 0 ? (
            <p className="text-muted-foreground text-sm">
              {gone.length === 1
                ? `${gone[0]?.name ?? "One service"} is no longer in this vault, so it is left out.`
                : `${gone.length} of its services are no longer in this vault, so they are left out.`}
            </p>
          ) : null}
          {held.length > 0 ? (
            <p className="text-muted-foreground text-sm">
              {held.length === 1
                ? `${held[0]?.name ?? "One service"} cannot be given to a session now, so it is left out.`
                : `${held.length} of its services cannot be given to a session now, so they are left out.`}
            </p>
          ) : null}
          {every.data?.truncated ? (
            <p className="text-muted-foreground text-sm">
              This vault has more services than one session can be given at the
              start. The first {services?.length} are listed. Add others from
              the session&rsquo;s page.
            </p>
          ) : null}
          <SessionEndsField
            value={end}
            dayProblem={dayProblem}
            disabled={start.isPending}
            onChange={(next) => {
              setEnd(next);
              start.reset();
            }}
          />
          {start.isError && !nameTaken && sourceProblem === null ? (
            <p role="alert" className="text-destructive text-sm">
              {startRefusalWords(start.error)}
              <RequestIdLine requestId={requestIdOf(start.error)} />
            </p>
          ) : null}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground max-sm:order-last"
              title={startSessionPrompt(vault.name)}
              onClick={() => void prompt.copy(startSessionPrompt(vault.name))}
            >
              {prompt.copied ? (
                <Check aria-hidden="true" />
              ) : (
                <Copy aria-hidden="true" />
              )}
              {prompt.copied
                ? "Prompt copied"
                : "Or copy a prompt for your agent"}
            </Button>
            <Button
              type="submit"
              loading={start.isPending}
              disabled={nothingTicked || services === undefined || !sourcesRead}
            >
              {start.isPending ? "Starting…" : "Start session"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </>
  );
};
