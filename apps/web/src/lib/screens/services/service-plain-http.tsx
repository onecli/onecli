"use client";

import { useId } from "react";
import { Switch } from "@onecli/ui/components/switch";
import { useSetServicePlainHttp } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { serviceWriteProblem } from "./service-writes";

export interface ServicePlainHttpProps {
  service: Pick<Service, "id" | "allowPlainHttp">;
}

/**
 * The service's advanced setting: may the gateway send it over plain
 * http://. Off unless a person turns it on, because over http the value
 * crosses the network unencrypted. Who may change it is the API's rule; a
 * refusal shows here, and the switch keeps the service's stored value.
 */
export const ServicePlainHttp = ({ service }: ServicePlainHttpProps) => {
  const setPlainHttp = useSetServicePlainHttp();
  const labelId = useId();
  const hintId = useId();
  const problem = setPlainHttp.isError
    ? serviceWriteProblem(setPlainHttp.error, "plainHttp")
    : null;

  // While the call runs the switch shows the value asked for, and is
  // disabled so a second flip cannot send a second call. After a refusal
  // it shows the stored value again.
  const checked = setPlainHttp.isPending
    ? setPlainHttp.variables.allowPlainHttp
    : service.allowPlainHttp;

  return (
    <section
      aria-labelledby={labelId}
      className="bg-card w-full max-w-2xl rounded-lg border text-sm"
    >
      <div className="border-border-soft border-b px-3 py-2.5">
        <h2 className="font-medium">Advanced</h2>
      </div>
      <div className="flex items-start justify-between gap-4 px-3 py-3">
        <div className="grid gap-1">
          <span id={labelId} className="font-medium">
            Allow over plain HTTP
          </span>
          <p id={hintId} className="text-muted-foreground">
            Lets the gateway send this service to its hosts over http://, not
            only https://. Off by default: over plain HTTP the value crosses the
            network unencrypted. Turn it on only for a host that has no HTTPS,
            on a network you trust.
          </p>
          {problem ? (
            <p role="alert" className="text-destructive">
              {problem.message}
              <RequestIdLine requestId={problem.requestId} />
            </p>
          ) : null}
        </div>
        <Switch
          aria-labelledby={labelId}
          aria-describedby={hintId}
          checked={checked}
          disabled={setPlainHttp.isPending}
          onCheckedChange={(next) => {
            if (setPlainHttp.isPending) return;
            setPlainHttp.mutate({ id: service.id, allowPlainHttp: next });
          }}
          className="mt-0.5"
        />
      </div>
    </section>
  );
};
