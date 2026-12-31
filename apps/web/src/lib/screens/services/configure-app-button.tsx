"use client";

import { Button } from "@onecli/ui/components/button";
import { useReconnect } from "./use-reconnect";
import type { UseReconnectOptions } from "./use-reconnect";

export type ConfigureAppButtonProps = Pick<
  UseReconnectOptions,
  "service" | "appName"
> & {
  /** The app connects with a sign-in: the button then reads Reconnect.
   *  False for one given its keys in a form, which reads Configure. */
  signsIn: boolean;
};

/**
 * An app's own button in its facts: Reconnect signs in to it again, and
 * Configure gives it its keys again. The word says which, so a person who
 * signed in is never told to configure anything.
 */
export const ConfigureAppButton = ({
  service,
  appName,
  signsIn,
}: ConfigureAppButtonProps) => {
  const verb = signsIn ? "Reconnect" : "Configure";
  const { start, dialog } = useReconnect({ service, appName, signsIn, verb });
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="touch-reach shrink-0"
        aria-label={`${verb} ${service.name}`}
        onClick={(event) => start?.(event.currentTarget)}
      >
        {verb}
      </Button>
      {dialog}
    </>
  );
};
