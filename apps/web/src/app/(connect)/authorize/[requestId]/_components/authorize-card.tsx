"use client";

import { useState } from "react";
import { mcpAppOffMessage } from "@onecli/api/lib/mcp-app-off-message";
import { Button } from "@onecli/ui/components/button";
import { useReadFirst } from "@/app/(connect)/_components/use-read-first";
import { useDecideMcpAuthorization } from "@/hooks/use-mcp-authorization";
import { useOrgMcpApps } from "@/hooks/use-org-mcp-apps";
import { refusalText } from "@/lib/api/v2-client";
import type { McpAuthorization } from "@/lib/api/v2-mcp";
import { PageCard } from "@/lib/components/page-card";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { servicePermissionPath } from "@/lib/navigation";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { MoreServicesNote } from "@/lib/screens/sessions/more-services-note";
import {
  sessionEndBody,
  sessionEndDayProblem,
} from "@/lib/screens/sessions/session-ends";
import {
  SessionEndsField,
  type SessionEndDraft,
} from "@/lib/screens/sessions/session-ends-field";
import { SessionServicesField } from "@/lib/screens/sessions/session-services-field";
import { AuthorizeWho } from "./authorize-who";
import {
  isKnownApp,
  NO_END_NOTE,
  onlyIfYouStartedIt,
  PICK_A_SERVICE,
  STARTING_END,
  UNKNOWN_APP_CAUTION,
} from "./authorize-words";
import {
  useAuthorizeServices,
  type AuthorizePlace,
} from "./use-authorize-services";

export interface AuthorizeCardProps {
  request: McpAuthorization;
  /** The vault the app would use. Null: none is chosen. */
  place: AuthorizePlace | null;
  /** The vault is still being found, so Approve waits. Once it is not and
   *  there is no vault, only Deny is offered. */
  finding: boolean;
  /** The vault's rows: the pick, the one vault the request names, or why
   *  there is none. */
  children: React.ReactNode;
}

/**
 * A chat app's request, explained: which app asks and where it sends the
 * person back, the vault, the services it would get (every one ticked to
 * start), how long it stays connected, then Deny and Approve.
 *
 * The services and the end are the fields New agent session uses: an
 * approval starts an ordinary agent session. Approve is off while the
 * organization of the vault has the app turned off, and the card says so
 * in the words the API refuses it with.
 *
 * Deny and Approve are off for the card's first second on screen
 * (`useReadFirst`): the app opens this page by itself. After an answer
 * they stay off, as the browser is leaving for the app. A refusal is
 * shown in the API's own words.
 */
export const AuthorizeCard = ({
  request,
  place,
  finding,
  children,
}: AuthorizeCardProps) => {
  const decide = useDecideMcpAuthorization(request.id);
  const gives = useAuthorizeServices(place);
  const mcpApps = useOrgMcpApps({
    organizationId: place?.organizationId,
    enabled: place !== null,
  });
  const [end, setEnd] = useState<SessionEndDraft>({
    choice: STARTING_END,
    day: "",
  });
  const [checked, setChecked] = useState(false);
  const read = useReadFirst(request.id);

  // An answer that went through keeps its button busy: the browser is on
  // its way to the app.
  const sent =
    decide.isPending || decide.isSuccess
      ? (decide.variables?.decision ?? null)
      : null;
  const off = sent !== null || !read;
  const turnedOff =
    mcpApps.data?.some((app) => app.id === request.app.id && !app.allowed) ??
    false;
  const { services, selected } = gives;
  const nothingTicked =
    services !== undefined && services.length > 0 && selected.size === 0;
  const canApprove =
    place !== null && !turnedOff && services !== undefined && selected.size > 0;
  const dayProblem =
    checked && end.choice === "date" ? sessionEndDayProblem(end.day) : null;

  const approve = () => {
    if (off || place === null || !canApprove) return;
    setChecked(true);
    const ends = sessionEndBody(end.choice, end.day);
    if (!ends) return;
    decide.mutate({
      decision: "approve",
      organizationId: place.organizationId,
      approval: { vaultId: place.vaultId, services: [...selected], ...ends },
    });
  };

  return (
    <PageCard
      aria-label="The request"
      className="border-ask-border motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-safe:ease-out"
    >
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          approve();
        }}
      >
        <AuthorizeWho request={request} />

        <fieldset
          disabled={sent !== null}
          className="flex min-w-0 flex-col gap-5 p-5"
        >
          {isKnownApp(request.app) ? null : (
            <p className="border-ask-border bg-ask-wash text-ask-foreground rounded-lg border px-4 py-3 text-sm">
              {UNKNOWN_APP_CAUTION}
            </p>
          )}
          {children}
          {place === null ? null : gives.every.isError ? (
            <ScreenError
              title="Could not load this vault's services"
              requestId={requestIdOf(gives.every.error)}
              onRetry={() => void gives.every.refetch()}
              retrying={gives.every.isFetching}
            />
          ) : (
            <>
              <SessionServicesField
                services={services}
                apps={gives.apps}
                selected={selected}
                sharedFailed={gives.sharedFailed}
                problem={nothingTicked ? PICK_A_SERVICE : null}
                serviceHref={(service) =>
                  servicePermissionPath(place.organizationId, place.vaultId, {
                    id: service.id,
                    shared: service.shared !== undefined,
                  })
                }
                onChange={(next) => {
                  gives.choose(next);
                  decide.reset();
                }}
              />
              {gives.cut ? (
                <MoreServicesNote listed={services?.length} />
              ) : null}
              <SessionEndsField
                inline
                value={end}
                dayProblem={dayProblem}
                noEndNote={NO_END_NOTE}
                onChange={(next) => {
                  setEnd(next);
                  decide.reset();
                }}
              />
            </>
          )}
          {turnedOff ? (
            <p role="alert" className="text-destructive text-sm">
              {mcpAppOffMessage(request.app)}
            </p>
          ) : null}
          {decide.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {refusalText(decide.error)}
              <RequestIdLine requestId={requestIdOf(decide.error)} />
            </p>
          ) : null}
        </fieldset>

        <div className="bg-muted/40 flex flex-col gap-3 border-t px-5 py-4">
          {/* On a phone the two stack, Approve on top, under the thumb. */}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="max-sm:h-11"
              loading={sent === "deny"}
              disabled={off}
              onClick={() => {
                if (!off) decide.mutate({ decision: "deny" });
              }}
            >
              {sent === "deny" ? "Denying…" : "Deny"}
            </Button>
            {finding || place !== null ? (
              <Button
                type="submit"
                className="max-sm:h-11"
                loading={sent === "approve"}
                disabled={off || !canApprove}
              >
                {sent === "approve" ? "Approving…" : "Approve"}
              </Button>
            ) : null}
          </div>
          <p className="text-muted-foreground text-xs">
            {onlyIfYouStartedIt(request.app)}
          </p>
        </div>
      </form>
    </PageCard>
  );
};
