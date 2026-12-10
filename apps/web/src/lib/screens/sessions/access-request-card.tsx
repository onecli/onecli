"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";
import { cn } from "@onecli/ui/lib/utils";
import type { useAnswerAccessRequest } from "@/hooks/use-access-requests";
import { useAgentSession } from "@/hooks/use-agent-sessions";
import { useEveryVaultService } from "@/hooks/use-services";
import type { AccessRequest } from "@/lib/api/v2-access-requests";
import type { App } from "@/lib/api/v2-apps";
import { V2ApiError } from "@/lib/api/v2-client";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { sessionPath } from "@/lib/navigation";
import { waitedFor } from "@/lib/screens/activity/activity-words";
import { AddServiceDialog } from "@/lib/screens/add-service/add-service-dialog";
import { requestIdOf } from "@/lib/screens/refusals";
import {
  SHARED_UNREAD,
  addStartFor,
  answerRefusalWords,
  asksFor,
  servicesForWanted,
  wantedName,
} from "./access-request-words";
import { momentOf } from "./session-words";
import { usePickableServices } from "./use-pickable-services";

/** A reason longer than this may not fit its box, which then scrolls. */
const LONG_REASON = 200;

export interface AccessRequestCardProps {
  orgId: string;
  request: AccessRequest;
  /** The vault's name, for the Add service dialog's title. */
  vaultName: string;
  /** In a list of more than one vault's requests (the bell): the card
   *  says which vault. A session's name is its own only within a vault. */
  nameVault?: boolean;
  /** The catalogue, to name an app the vault does not have yet. */
  apps?: readonly App[];
  /** The shared Deny / Allow mutation: one answer at a time. */
  answer: ReturnType<typeof useAnswerAccessRequest>;
  /** On the session's own page the name is not a link to it. */
  linkSession?: boolean;
  /** A link named this request (`?request=`): it is marked and scrolled to. */
  marked?: boolean;
}

/**
 * One access request waiting on a person: which session asks, for what,
 * the reason in quotes, how long it has waited, Deny and Allow. The bell,
 * the Overview and the session's page draw the same card.
 *
 * The session's name and the reason are an agent's own words: they are
 * drawn as text, never as markup or a link's address.
 *
 * When the vault has no such service the card says so and offers to add
 * it. Once the vault has one that answers what was asked, Allow gives the
 * session that service. When it has several, the person picks which, and
 * Allow is off until they do.
 */
export const AccessRequestCard = ({
  orgId,
  request,
  vaultName,
  nameVault = false,
  apps,
  answer,
  linkSession = true,
  marked = false,
}: AccessRequestCardProps) => {
  const [addOpen, setAddOpen] = useState(false);
  // What the vault lacked when the session asked, by the id or host it
  // named. Read only for such a request: the others name their service.
  const lacking =
    request.kind === "service" && request.service === null
      ? request.wanted
      : null;
  // What the session can be given, counted as the API counts it: the
  // vault's own services and the shared ones it may use, less what the
  // session lists already.
  const every = useEveryVaultService(request.vaultId, lacking !== null);
  const session = useAgentSession(request.sessionId, lacking !== null);
  const { services, sharedFailed } = usePickableServices(every.data?.services, {
    vaultId: request.vaultId,
    enabled: lacking !== null,
  });
  // A session drawn from a list's row names no service yet: wait for its
  // own read.
  const known =
    services !== undefined &&
    session.data !== undefined &&
    !session.isPlaceholderData;
  const matches =
    lacking && known
      ? servicesForWanted(
          lacking,
          services,
          new Set(session.data.services.map((service) => service.id)),
        )
      : [];
  // The reads that say what can be given failed: the card says so, where
  // it would otherwise leave Allow off with no word why.
  const unread = lacking !== null && (every.isError || session.isError);
  // The vault holds more services than one read lists: one that answers
  // may be among the rest, so the card does not claim the vault has none.
  const cut = every.data?.truncated === true && matches.length === 0;
  // Several services answer it (two GitHub connections, say): the person
  // says which, and nothing is given until they do.
  const [chosen, setChosen] = useState<string | null>(null);
  const mustChoose = matches.length > 1;
  const found = mustChoose
    ? (matches.find((service) => service.id === chosen) ?? null)
    : (matches[0] ?? null);
  // The organization's shared services could not be read, and nothing of
  // the vault's own answers: a shared one may, so the card does not claim
  // the vault has none. A failed read is not "none".
  const sharedUnread =
    lacking !== null && known && sharedFailed && matches.length === 0;
  // Known only once the vault's services are read: until then the card
  // does not claim the vault lacks it.
  const noneYet =
    lacking !== null && known && !cut && !sharedUnread && matches.length === 0;
  // Nothing to allow: the vault has no such service (yet), or the service
  // the session named is gone.
  const nothingToGive =
    request.kind === "service" && request.service === null && found === null;
  const chooseId = useId();

  const mine = answer.variables?.request.id === request.id;
  const busy = (decision: "allow" | "deny") =>
    answer.isPending && mine && answer.variables?.answer.decision === decision;
  const failed = answer.isError && mine ? answer.error : null;

  const decide = (decision: "allow" | "deny") =>
    answer.mutate({
      request,
      answer: {
        decision,
        ...(decision === "allow" && found && { serviceId: found.id }),
      },
    });

  return (
    <li
      className={cn(
        "flex flex-col gap-3 px-4 py-3",
        marked && "bg-ask-wash/50",
      )}
      aria-current={marked ? "true" : undefined}
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 text-sm break-words">
            {linkSession ? (
              <Link
                href={sessionPath(orgId, request.vaultId, request.sessionId)}
                className={cn(TEXT_LINK_CLASS, "font-medium")}
              >
                {request.sessionName}
              </Link>
            ) : (
              <span className="font-medium">{request.sessionName}</span>
            )}{" "}
            asks {asksFor(request, apps)}
          </p>
          <time
            dateTime={request.createdAt}
            title={momentOf(request.createdAt)}
            className="text-muted-foreground shrink-0 text-xs whitespace-nowrap"
          >
            {waitedFor(request.createdAt)}
          </time>
        </div>
        {nameVault && vaultName !== "" ? (
          <p className="text-muted-foreground text-xs break-words">
            On {vaultName}
          </p>
        ) : null}
        {request.reason ? (
          // A reason can be 500 characters. It scrolls in its own box, so
          // the answers under it stay in view (the bell is a small box),
          // and the box takes the keyboard so its rest can be read.
          <p
            className="text-muted-foreground max-h-24 overflow-y-auto text-sm break-words"
            tabIndex={request.reason.length > LONG_REASON ? 0 : undefined}
          >
            “{request.reason}”
          </p>
        ) : null}
        {lacking && found && !mustChoose ? (
          <p className="text-muted-foreground text-xs">
            Allow gives it {found.name}.
          </p>
        ) : null}
        {lacking && mustChoose ? (
          <div className="flex flex-col gap-1.5 pt-1">
            <Label htmlFor={chooseId} className="text-xs font-normal">
              This vault has {matches.length} {wantedName(lacking, apps)}{" "}
              services. Choose which one it gets.
            </Label>
            <Select
              value={chosen ?? ""}
              disabled={answer.isPending}
              onValueChange={setChosen}
            >
              <SelectTrigger id={chooseId} size="sm" className="w-full">
                <SelectValue placeholder="Choose a service" />
              </SelectTrigger>
              <SelectContent>
                {matches.map((service) => (
                  <SelectItem key={service.id} value={service.id}>
                    {service.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
        {noneYet ? (
          <p className="text-ask-foreground text-sm">
            This vault has no {wantedName(lacking, apps)} yet.
          </p>
        ) : null}
        {lacking && known && cut ? (
          <p className="text-muted-foreground text-sm">
            This vault has too many services to check here. Give it one with Add
            service on the session&apos;s page.
          </p>
        ) : null}
        {sharedUnread && !cut ? (
          <p role="alert" className="text-destructive text-sm">
            {SHARED_UNREAD}
          </p>
        ) : null}
        {unread ? (
          <p role="alert" className="text-destructive text-sm">
            Could not read what this session can be given.{" "}
            <button
              type="button"
              className={TEXT_LINK_CLASS}
              onClick={() => {
                if (every.isError) void every.refetch();
                if (session.isError) void session.refetch();
              }}
            >
              Try again
            </button>
          </p>
        ) : null}
        {request.kind === "service" && !request.service && !lacking ? (
          <p className="text-muted-foreground text-sm">
            The service it asked for is gone, so there is nothing to allow.
          </p>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="text-destructive text-sm">
          {answerRefusalWords(
            failed instanceof V2ApiError ? failed.status : null,
          )}
          <RequestIdLine requestId={requestIdOf(failed)} />
        </p>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          className="text-destructive-foreground"
          disabled={answer.isPending}
          loading={busy("deny")}
          onClick={() => decide("deny")}
        >
          {busy("deny") ? "Denying…" : "Deny"}
        </Button>
        {noneYet ? (
          <Button
            size="sm"
            disabled={answer.isPending}
            onClick={() => setAddOpen(true)}
          >
            <Plus aria-hidden="true" />
            Add {wantedName(lacking, apps)}
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={answer.isPending || nothingToGive}
            loading={busy("allow")}
            onClick={() => decide("allow")}
          >
            {busy("allow") ? "Allowing…" : "Allow"}
          </Button>
        )}
      </div>
      {lacking ? (
        <AddServiceDialog
          vault={{ id: request.vaultId, name: vaultName, logoUrl: null }}
          open={addOpen}
          onOpenChange={setAddOpen}
          start={addStartFor(lacking, apps)}
        />
      ) : null}
    </li>
  );
};
