"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { Label } from "@onecli/ui/components/label";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { requestIdOf } from "@/lib/screens/refusals";
import { ServiceChips } from "./service-chips";
import { ServicesPicker } from "./services-picker";
import type { SessionAccess } from "./use-session-access";

export interface AccessFieldProps {
  /** Who gets the services: "Claude Code", "Each sandbox". */
  who: string;
  access: SessionAccess;
}

/**
 * "<who> can use", over the services the session gets, as the command or
 * the prompt names them: a field of chips that opens the list to pick
 * from (`ServicesPicker`). With none of the vault's own to pick, the
 * chips alone. When the services cannot be read it says so, and no
 * command or prompt is shown: it would give every one.
 */
export const AccessField = ({ who, access }: AccessFieldProps) => {
  const labelId = useId();
  const fieldId = useId();
  const problemId = useId();
  if (access.failed)
    return (
      <p role="alert" className="text-destructive text-[13px]">
        Could not load this vault&rsquo;s services.{" "}
        <Button
          type="button"
          variant="link"
          size="xs"
          className="h-auto px-0"
          loading={access.retrying}
          onClick={access.retry}
        >
          Try again
        </Button>
        <RequestIdLine requestId={requestIdOf(access.error)} />
      </p>
    );
  const { options } = access;
  const pickable = options !== undefined && (access.own?.length ?? 0) > 0;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {/* A click on the words opens the list, as on any field. The line
          height is the other questions' in the step. */}
      <Label
        id={labelId}
        htmlFor={pickable ? fieldId : undefined}
        className="leading-5"
      >
        {who} can use
      </Label>
      {options === undefined ? (
        <Skeleton
          role="status"
          aria-label="Loading services"
          className="h-9 w-full"
        />
      ) : pickable ? (
        <ServicesPicker
          id={fieldId}
          labelledBy={labelId}
          services={options}
          apps={access.apps}
          gets={access.gets}
          selected={access.selected}
          onChange={access.choose}
          sharedFailed={access.sharedFailed}
          canPickAll={access.canPickAll}
          problemId={access.none ? problemId : null}
        />
      ) : access.gets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <ServiceChips services={access.gets} apps={access.apps} />
        </div>
      ) : (
        // The shared ones could not be read, and the vault has none of its
        // own: the command gives what there is.
        <span className="text-sm">Every service</span>
      )}
      {access.none ? (
        <p id={problemId} role="alert" className="text-destructive text-[13px]">
          Pick at least one service.
        </p>
      ) : null}
    </div>
  );
};
