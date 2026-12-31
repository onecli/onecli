"use client";

import { Button } from "@onecli/ui/components/button";
import { useReconnect } from "./use-reconnect";
import type { UseReconnectOptions } from "./use-reconnect";

export interface ReconnectAppButtonProps extends Pick<
  UseReconnectOptions,
  "service" | "appName"
> {
  /** `xs` beside a row's tags, to be as tall as they are. */
  size?: "sm" | "xs";
}

/**
 * Reconnect, where an app says it must be signed in to again (its row, the
 * notice over the vault's pages): one press opens the app's sign-in. Always
 * a sign-in: only a saved one is refused, never a pasted key.
 */
export const ReconnectAppButton = ({
  service,
  appName,
  size = "sm",
}: ReconnectAppButtonProps) => {
  const { start, dialog } = useReconnect({ service, appName, signsIn: true });
  return (
    <>
      <Button
        variant="outline"
        size={size}
        // A row's is small. A finger gets more of it.
        className={size === "xs" ? "pointer-coarse:h-8" : undefined}
        onClick={(event) => start?.(event.currentTarget)}
        aria-label={`Reconnect ${service.name}`}
      >
        Reconnect
      </Button>
      {dialog}
    </>
  );
};
