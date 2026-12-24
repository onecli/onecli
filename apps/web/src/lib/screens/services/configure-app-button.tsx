"use client";

import { Button } from "@onecli/ui/components/button";
import { useReconnect } from "./use-reconnect";
import type { UseReconnectOptions } from "./use-reconnect";

export type ConfigureAppButtonProps = Pick<
  UseReconnectOptions,
  "service" | "appName" | "signsIn"
>;

/** An app's Configure: signs in to it again, or gives it its keys again. */
export const ConfigureAppButton = (props: ConfigureAppButtonProps) => {
  const { start, dialog } = useReconnect({ ...props, verb: "Configure" });
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="touch-reach shrink-0"
        onClick={(event) => start?.(event.currentTarget)}
      >
        Configure
      </Button>
      {dialog}
    </>
  );
};
