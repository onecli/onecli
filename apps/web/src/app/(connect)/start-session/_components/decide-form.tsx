"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import {
  useApproveSessionRequest,
  useDenySessionRequest,
  useRequestVaultServices,
  useRequestVaultSources,
  useRequestVaults,
} from "@/hooks/use-agent-session-request";
import type { Me } from "@/lib/api/me";
import {
  REQUEST_VAULTS_LIMIT,
  refusalText,
  type AgentSessionRequest,
} from "@/lib/api/v2-agent-session-requests";
import { useWrongCodeLock } from "@/hooks/use-wrong-code-lock";
import { servicePermissionPath } from "@/lib/navigation";
import { momentOf } from "@/lib/screens/sessions/session-words";
import {
  DEFAULT_SESSION_END,
  sessionEndBody,
  sessionEndDayProblem,
} from "@/lib/screens/sessions/session-ends";
import {
  SessionEndsField,
  type SessionEndDraft,
} from "@/lib/screens/sessions/session-ends-field";
import {
  SESSION_NAME_MAX,
  SESSION_NAME_TAKEN,
  isSessionNameTaken,
  sessionNameProblem,
} from "@/lib/screens/sessions/session-name-rule";
import { SessionServicesField } from "@/lib/screens/sessions/session-services-field";
import {
  listableSources,
  sourceRefusal,
} from "@/lib/screens/sessions/session-source-words";
import { usePickableServices } from "@/lib/screens/sessions/use-pickable-services";
import { ChoiceList } from "./choice-list";
import { PhishingWarning } from "./phishing-warning";
import { givenCount } from "./start-session-words";

export type RequestDecision =
  | {
      kind: "approved";
      vaultName: string;
      serviceCount: number;
      sourceCount: number;
    }
  | { kind: "denied" };

export interface DecideFormProps {
  request: AgentSessionRequest;
  userCode: string;
  organizations: Me["organizations"];
  organizationId: string;
  onOrganizationChange: (organizationId: string) => void;
  onDecided: (decision: RequestDecision) => void;
}

const NO_SERVICES: ReadonlySet<string> = new Set();

/**
 * The second step: which agent asked, then what its session gets. The
 * vault (picked for the person only when they can use exactly one, and
 * always named), a name, the services and when it ends: the same three
 * fields as New agent session. Approve is off until a service or a
 * password manager is ticked.
 *
 * What the request says about itself (its name, what it runs on, which
 * agent it says it is) is an agent's own words: drawn as text, never as
 * markup or a link.
 */
export const DecideForm = ({
  request,
  userCode,
  organizations,
  organizationId,
  onOrganizationChange,
  onDecided,
}: DecideFormProps) => {
  const nameId = useId();
  const nameErrorId = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const [name, setName] = useState(request.name ?? "");
  // The ticks belong to one vault: another vault starts with none.
  const [ticked, setTicked] = useState<{
    vaultId: string;
    ids: ReadonlySet<string>;
  } | null>(null);
  const [tickedSources, setTickedSources] = useState<{
    vaultId: string;
    ids: ReadonlySet<string>;
  } | null>(null);
  const [end, setEnd] = useState<SessionEndDraft>({
    choice: DEFAULT_SESSION_END,
    day: "",
  });
  const [checked, setChecked] = useState(false);

  const vaults = useRequestVaults(organizationId);
  const approve = useApproveSessionRequest();
  const deny = useDenySessionRequest();
  // Too many wrong codes: the API says how long to wait.
  const { locked, lockFrom } = useWrongCodeLock();

  const list = vaults.data?.data ?? [];
  const more = vaults.data ? vaults.data.nextCursor !== null : false;
  const only = list.length === 1 && !more ? list[0] : undefined;
  const vault = list.find((v) => v.id === (picked ?? only?.id));
  const every = useRequestVaultServices(organizationId, vault?.id);
  // The vault's own and the shared ones it may use, read in the
  // organization the person chose: this page's address names none.
  const { services, sharedFailed } = usePickableServices(every.data?.services, {
    vaultId: vault?.id,
    organizationId,
  });
  const selected =
    vault && ticked?.vaultId === vault.id ? ticked.ids : NO_SERVICES;
  // The vault's paired password managers, as in New agent session: one a
  // session can list is a row to tick, and only such a one is ever sent.
  const paired = useRequestVaultSources(organizationId, vault?.id);
  const listableIds = new Set(
    listableSources(paired.data ?? []).map((source) => source.id),
  );
  const selectedSources: ReadonlySet<string> =
    vault && tickedSources?.vaultId === vault.id
      ? new Set([...tickedSources.ids].filter((id) => listableIds.has(id)))
      : NO_SERVICES;
  const sourcesRead = paired.data !== undefined || paired.isError;
  const nothingTicked = selected.size === 0 && selectedSources.size === 0;

  const busy = approve.isPending || deny.isPending || locked;
  const refused = approve.isError
    ? approve.error
    : deny.isError
      ? deny.error
      : null;
  // The API refused a password manager that was ticked: its sentence goes
  // at the password managers.
  const sourceProblem = approve.isError ? sourceRefusal(approve.error) : null;
  // A name a live session already has is the name field's problem.
  const nameTaken = approve.isError && isSessionNameTaken(approve.error);
  const nameProblem = checked
    ? (sessionNameProblem(name, { optional: true }) ??
      (nameTaken ? SESSION_NAME_TAKEN : null))
    : null;
  const dayProblem =
    checked && end.choice === "date" ? sessionEndDayProblem(end.day) : null;

  const changeOrganization = (next: string) => {
    setPicked(null);
    approve.reset();
    onOrganizationChange(next);
  };

  const submit = () => {
    if (!vault || busy || nothingTicked || !sourcesRead) return;
    setChecked(true);
    const ends = sessionEndBody(end.choice, end.day);
    if (sessionNameProblem(name, { optional: true }) || !ends) return;
    approve.mutate(
      {
        id: request.id,
        userCode,
        organizationId,
        session: {
          vaultId: vault.id,
          services: [...selected],
          ...(selectedSources.size > 0 && {
            sourceIds: [...selectedSources],
          }),
          ...(name.trim() && { name: name.trim() }),
          ...ends,
        },
      },
      {
        onSuccess: () =>
          onDecided({
            kind: "approved",
            vaultName: vault.name,
            serviceCount: selected.size,
            sourceCount: selectedSources.size,
          }),
        onError: (error) => {
          lockFrom(error);
          // A refused password manager means the list here was stale.
          if (sourceRefusal(error) !== null) void paired.refetch();
        },
      },
    );
  };

  return (
    <form
      noValidate
      className="flex min-w-0 flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <PhishingWarning userCode={userCode} />

      {/* What the asker says of itself: its own words, which nobody has
          checked. Labelled as its words, drawn as text, in no heading. */}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
        <dt className="text-muted-foreground">It calls itself</dt>
        <dd className="min-w-0 break-words">
          {request.name ?? "It gave no name"}
        </dd>
        <dt className="text-muted-foreground">It says it is</dt>
        <dd className="min-w-0 break-words">{request.kind ?? "Not said"}</dd>
        <dt className="text-muted-foreground">It says it runs on</dt>
        <dd className="min-w-0 break-words">{request.runtime ?? "Not said"}</dd>
        <dt className="text-muted-foreground">Answer by</dt>
        <dd className="min-w-0">
          <time dateTime={request.expiresAt}>
            {momentOf(request.expiresAt)}
          </time>
        </dd>
      </dl>

      {organizations.length > 1 ? (
        <ChoiceList
          label="Organization"
          choices={organizations.map((o) => ({ id: o.id, label: o.name }))}
          value={organizationId}
          onChange={changeOrganization}
          disabled={busy}
        />
      ) : null}

      {vaults.isPending ? (
        // The choice list's shape: its label and two choices.
        <div aria-busy="true" className="flex flex-col gap-2">
          <span className="sr-only">Loading your vaults</span>
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : vaults.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {refusalText(vaults.error)}
        </p>
      ) : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          You have no vault to start a session on here. Make one first, then ask
          the agent to start again.
        </p>
      ) : only ? (
        // One vault: nothing to pick, and it is still named.
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">Vault</p>
          <p className="min-w-0 break-words">{only.name}</p>
        </div>
      ) : (
        <ChoiceList
          label="Start it on this vault"
          choices={list.map((v) => ({ id: v.id, label: v.name }))}
          value={vault?.id ?? ""}
          onChange={(next) => {
            setPicked(next);
            approve.reset();
          }}
          disabled={busy}
        />
      )}
      {more ? (
        <p className="text-sm text-muted-foreground">
          Showing your first {REQUEST_VAULTS_LIMIT} vaults.
        </p>
      ) : null}

      {vault ? (
        <>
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
              disabled={busy}
              aria-invalid={nameProblem !== null}
              aria-describedby={nameProblem ? nameErrorId : undefined}
              onChange={(event) => {
                setName(event.target.value);
                approve.reset();
              }}
            />
            {nameProblem ? (
              <p
                id={nameErrorId}
                role="alert"
                className="text-sm text-destructive"
              >
                {nameProblem}
              </p>
            ) : null}
          </div>
          {every.isError ? (
            <p role="alert" className="text-sm text-destructive">
              {refusalText(every.error)}
            </p>
          ) : (
            <SessionServicesField
              services={sourcesRead ? services : undefined}
              sources={{
                paired: paired.data ?? [],
                selected: selectedSources,
                failed: paired.isError,
                problem: sourceProblem,
                onChange: (next) => {
                  setTickedSources({ vaultId: vault.id, ids: next });
                  approve.reset();
                },
              }}
              selected={selected}
              disabled={busy}
              sharedFailed={sharedFailed}
              serviceHref={(service) =>
                servicePermissionPath(organizationId, vault.id, {
                  id: service.id,
                  shared: service.shared !== undefined,
                })
              }
              onChange={(next) => {
                setTicked({ vaultId: vault.id, ids: next });
                approve.reset();
              }}
            />
          )}
          {every.data?.truncated ? (
            <p className="text-sm text-muted-foreground">
              This vault has more services than one session can be given at the
              start. The first {every.data.services.length} are listed. Add
              others from the session&rsquo;s page.
            </p>
          ) : null}
          <SessionEndsField
            value={end}
            dayProblem={dayProblem}
            disabled={busy}
            onChange={(next) => {
              setEnd(next);
              approve.reset();
            }}
          />
          <p className="text-sm">
            {nothingTicked
              ? `Tick the services of ${vault.name} this session may use.`
              : `The session gets ${givenCount(selected.size, selectedSources.size)} of ${vault.name}, and nothing else.`}
          </p>
        </>
      ) : null}

      {refused && !nameTaken && sourceProblem === null ? (
        <p role="alert" className="text-sm text-destructive">
          {refusalText(refused)}
        </p>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <Button
          type="button"
          variant="outline"
          className="max-sm:h-11"
          loading={deny.isPending}
          disabled={busy}
          onClick={() =>
            deny.mutate(
              { id: request.id, userCode, organizationId },
              {
                onSuccess: () => onDecided({ kind: "denied" }),
                onError: lockFrom,
              },
            )
          }
        >
          {deny.isPending ? "Denying…" : "Deny"}
        </Button>
        <Button
          type="submit"
          className="max-sm:h-11"
          loading={approve.isPending}
          disabled={!vault || busy || nothingTicked || !sourcesRead}
        >
          {approve.isPending ? "Approving…" : "Approve"}
        </Button>
      </div>
    </form>
  );
};
