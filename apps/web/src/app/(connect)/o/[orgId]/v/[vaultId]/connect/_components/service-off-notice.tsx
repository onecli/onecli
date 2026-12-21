"use client";

import { Button } from "@onecli/ui/components/button";
import { useTurnOnService } from "@/hooks/use-services";
import { isNotYours } from "@/lib/screens/refusals";

export interface ServiceOffNoticeProps {
  appName: string;
  vaultName: string;
  serviceId: string;
}

/**
 * An app the vault holds, signed in but turned off: the gateway leaves it
 * out until it is on again. One button turns it on. Once on, the reads
 * behind the link refresh, and the page says it is already there.
 */
export const ServiceOffNotice = ({
  appName,
  vaultName,
  serviceId,
}: ServiceOffNoticeProps) => {
  const turnOn = useTurnOnService();
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center">
      <p className="text-sm text-balance text-muted-foreground">
        {appName} is in {vaultName}, but turned off. Agents cannot use it until
        it is on.
      </p>
      <Button
        type="button"
        loading={turnOn.isPending}
        onClick={() => turnOn.mutate({ id: serviceId })}
      >
        {turnOn.isPending ? "Turning on…" : `Turn on ${appName}`}
      </Button>
      {turnOn.isError ? (
        <p role="alert" className="text-sm text-balance text-destructive">
          {isNotYours(turnOn.error)
            ? `${appName} is no longer in ${vaultName}.`
            : "It could not be turned on. Try again."}
        </p>
      ) : null}
    </div>
  );
};
