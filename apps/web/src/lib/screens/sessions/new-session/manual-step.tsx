"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useStartSession } from "@/hooks/use-agent-sessions";
import { useApps } from "@/hooks/use-apps";
import { useEveryVaultService } from "@/hooks/use-services";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import {
  DEFAULT_SESSION_END,
  sessionEndBody,
  sessionEndDayProblem,
} from "../session-ends";
import { SessionEndsField, type SessionEndDraft } from "../session-ends-field";
import { SESSION_NAME_MAX, sessionNameProblem } from "../session-name-rule";
import { SessionServicesField } from "../session-services-field";
import { usePickableServices } from "../use-pickable-services";
import { startRefusalWords } from "./new-session-words";
import type { NewSessionVault } from "./new-session-vault";
import { StepHeader, type StepHeaderProps } from "./step-header";

export interface ManualStepProps extends Pick<
  StepHeaderProps,
  "onBack" | "titleRef"
> {
  orgId: string;
  vault: NewSessionVault;
  /** A start is on its way: the dialog must not close under it. */
  onPendingChange: (pending: boolean) => void;
  /** Given the token, once, and the session without it. */
  onStarted: (token: string, session: AgentSession) => void;
}

/**
 * Manual: a session token for an agent the person sets up themselves.
 * The services, when it ends, and a
 * name the server picks when it is left empty. Create is off until
 * something is ticked. The token goes to `onStarted` and nowhere else: the
 * mutation returns the session without it, so the cache never holds it.
 */
export const ManualStep = ({
  orgId,
  vault,
  onBack,
  titleRef,
  onPendingChange,
  onStarted,
}: ManualStepProps) => {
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

  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [end, setEnd] = useState<SessionEndDraft>({
    choice: DEFAULT_SESSION_END,
    day: "",
  });
  const [checked, setChecked] = useState(false);

  const nothingTicked = selected.size === 0;

  const nameProblem = checked
    ? sessionNameProblem(name, { optional: true })
    : null;
  const dayProblem =
    checked && end.choice === "date" ? sessionEndDayProblem(end.day) : null;

  const submit = () => {
    if (start.isPending || nothingTicked) return;
    setChecked(true);
    const ends = sessionEndBody(end.choice, end.day);
    if (sessionNameProblem(name, { optional: true }) || !ends) return;
    onPendingChange(true);
    start
      .mutateAsync({
        session: {
          vaultId: vault.id,
          services: [...selected],
          ...(name.trim() && { name: name.trim() }),
          ...ends,
        },
        reveal: (token, session) => {
          // The session is started: Done and the X work from here. What
          // the write does after (reading the lists again, telling the
          // gateway) must not hold the dialog shut on its token.
          onPendingChange(false);
          onStarted(token, session);
        },
      })
      // Shown in the dialog, which stays open.
      .catch(() => undefined)
      .finally(() => onPendingChange(false));
  };

  return (
    <>
      <StepHeader
        title="Manual"
        onBack={onBack}
        // The token comes once: Back waits for it.
        backDisabled={start.isPending}
        titleRef={titleRef}
      />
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
          <p className="text-muted-foreground -mt-2 text-sm">
            A session token for an agent you set up yourself.
          </p>
          <SessionServicesField
            services={services}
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
              setSelected(next);
              start.reset();
            }}
          />
          {every.data?.truncated ? (
            <p className="text-muted-foreground text-sm">
              This vault has more services than one session can be given at the
              start. The first {services?.length} are listed. Add others from
              the session&rsquo;s page.
            </p>
          ) : null}
          <div className="grid gap-5 sm:grid-cols-2">
            <SessionEndsField
              value={end}
              dayProblem={dayProblem}
              disabled={start.isPending}
              onChange={(next) => {
                setEnd(next);
                start.reset();
              }}
            />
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
                placeholder="release-bot"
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
          </div>
          {start.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {startRefusalWords(start.error)}
              <RequestIdLine requestId={requestIdOf(start.error)} />
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="submit"
              loading={start.isPending}
              disabled={nothingTicked || services === undefined}
            >
              {start.isPending ? "Creating…" : "Create session token"}
            </Button>
          </DialogFooter>
        </form>
      )}
    </>
  );
};
