"use client";

import { useId, useState } from "react";
import { TriangleAlert } from "lucide-react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { API_ORIGIN } from "@/lib/api-fetch";
import { appById } from "@/hooks/use-apps";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import { CopyField } from "@/lib/components/copy-field";
import { CLI_INSTALL_COMMAND } from "@/lib/screens/onboarding/cli-commands";
import {
  FROM_ENV_COMMAND,
  TOKEN_PLACES,
  connectCommand,
  isTokenPlace,
  selfHostApi,
  type TokenPlace,
} from "../session-token-words";
import { LiveFooter } from "./live-footer";
import { ServiceChips } from "./service-chips";
import { StepHeader, type StepHeaderProps } from "./step-header";
import { useSessionWatch } from "./use-live-watch";

export interface SessionTokenStepProps extends Pick<
  StepHeaderProps,
  "titleRef"
> {
  orgId: string;
  /** The session's token. It is drawn here and kept nowhere by this
   *  component: closing the dialog drops it. */
  token: string;
  session: AgentSession;
  apps: readonly App[] | undefined;
  onDone: () => void;
}

/**
 * "Your session token": the one time it is on screen, and the two places
 * an agent takes it from. A terminal reads it from the prompt (never the
 * shell's history), CI and Docker from `ONECLI_AGENT_TOKEN`. A self-host
 * names its API beside it: the CLI sends a token that comes with no API
 * named to the hosted one. Nothing above the foot is a link, so nothing
 * takes the page away from the token by accident.
 */
export const SessionTokenStep = ({
  orgId,
  token,
  session,
  apps,
  titleRef,
  onDone,
}: SessionTokenStepProps) => {
  const placeLabel = useId();
  const [place, setPlace] = useState<TokenPlace>("terminal");
  const watch = useSessionWatch(session.id);
  const api = selfHostApi(API_ORIGIN);

  return (
    <>
      <StepHeader title="Your session token" titleRef={titleRef} />
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-col gap-2">
          <CopyField value={token} label="The session token" />
          <p className="flex items-center gap-1.5 text-[13px] text-amber-700 dark:text-amber-400">
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            Copy it now. It is shown once.
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <span id={placeLabel} className="text-sm font-medium">
            Use it where the agent runs
          </span>
          <ToggleGroup
            type="single"
            variant="segmented"
            aria-labelledby={placeLabel}
            value={place}
            onValueChange={(next) => {
              if (isTokenPlace(next)) setPlace(next);
            }}
            className="w-full"
          >
            {Object.entries(TOKEN_PLACES).map(([value, label]) => (
              <ToggleGroupItem key={value} value={value} className="flex-1">
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {place === "terminal" ? (
            <div className="panel-enter flex flex-col gap-2 text-sm">
              <CopyField
                value={CLI_INSTALL_COMMAND}
                label="Install the CLI"
                copyLabel="Copy the install command"
              />
              <CopyField
                value={connectCommand(API_ORIGIN)}
                label="Connect"
                copyLabel="Copy the connect command"
              />
              <p className="text-muted-foreground">
                Paste the token when it asks. Then start your agent in a new
                shell.
              </p>
            </div>
          ) : (
            <div className="panel-enter flex flex-col gap-2 text-sm">
              <p>Add {api ? "two secrets" : "one secret"}:</p>
              <dl
                translate="no"
                className="divide-border border-input divide-y border text-[13px]"
              >
                <div className="flex items-center justify-between gap-3 px-3 py-2">
                  <dt className="font-mono text-xs">ONECLI_AGENT_TOKEN</dt>
                  <dd className="text-muted-foreground" translate="yes">
                    the token above
                  </dd>
                </div>
                {api ? (
                  <div className="flex items-center justify-between gap-3 px-3 py-2">
                    <dt className="font-mono text-xs">ONECLI_API_HOST</dt>
                    <dd className="truncate font-mono text-xs">{api}</dd>
                  </div>
                ) : null}
              </dl>
              <p className="mt-1">Then run this once, before the agent:</p>
              <CopyField
                value={CLI_INSTALL_COMMAND}
                label="Install the CLI"
                copyLabel="Copy the install command"
              />
              <CopyField
                value={FROM_ENV_COMMAND}
                label="Connect"
                copyLabel="Copy the connect command"
              />
              {/* Connect writes the settings for the shells after it: the
                  one that ran it keeps its own. */}
              <p className="text-muted-foreground">
                Then start the agent in a new login shell (
                <code
                  className="text-foreground font-mono text-xs"
                  translate="no"
                >
                  sh -l
                </code>
                ).
              </p>
            </div>
          )}
        </div>

        {session.services.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
            <span className="text-muted-foreground mr-0.5">It can use</span>
            <ServiceChips services={session.services} apps={apps} />
          </div>
        ) : null}
      </div>
      <LiveFooter
        orgId={orgId}
        vaultId={session.vaultId}
        watch={watch}
        waiting="Waiting for the agent's first call…"
        connected="The agent is connected. Waiting for it to use a service…"
        nameOf={(id) => {
          const service = session.services.find((s) => s.id === id);
          if (!service) return null;
          const app =
            service.kind === "app" ? appById(apps, service.app) : null;
          return app?.name ?? service.name;
        }}
        onDone={onDone}
      />
    </>
  );
};
