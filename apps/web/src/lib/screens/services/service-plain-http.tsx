"use client";

import { useId, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@onecli/ui/components/accordion";
import { Switch } from "@onecli/ui/components/switch";
import { useSetServicePlainHttp } from "@/hooks/use-services";
import type { Service } from "@/lib/api/v2-services";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { serviceWriteProblem } from "./service-writes";

export interface ServicePlainHttpProps {
  service: Pick<Service, "id" | "kind" | "allowPlainHttp">;
}

const ADVANCED = "advanced";

/**
 * Whether a service has the setting at all. An API key does: its host is
 * whatever a person typed, and may have no HTTPS. An app's and an LLM
 * provider's hosts are the vendor's own, always HTTPS, so they have none,
 * unless it is already on: then it shows, so it can be turned off.
 */
const hasPlainHttpSetting = (
  service: Pick<Service, "kind" | "allowPlainHttp">,
): boolean => service.kind === "api_key" || service.allowPlainHttp;

/**
 * The service's advanced setting, closed until asked for: may the gateway
 * send it over plain http://. Off unless a person turns it on, because
 * over http the value crosses the network unencrypted. One that is on is
 * open, so it is not on unseen: from the start, and when the service's
 * own read says so after its row in a list said off. Who may change it is
 * the API's rule; a refusal shows here, and the switch keeps the stored
 * value. Nothing is drawn for a service without the setting.
 */
export const ServicePlainHttp = ({ service }: ServicePlainHttpProps) => {
  const setPlainHttp = useSetServicePlainHttp();
  const labelId = useId();
  const hintId = useId();
  const [open, setOpen] = useState(service.allowPlainHttp);
  // The stored value last drawn: when it turns on, Advanced opens. Turned
  // off, it stays as the person left it.
  const [drawnOn, setDrawnOn] = useState(service.allowPlainHttp);
  if (service.allowPlainHttp !== drawnOn) {
    setDrawnOn(service.allowPlainHttp);
    if (service.allowPlainHttp) setOpen(true);
  }
  if (!hasPlainHttpSetting(service)) return null;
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
    <Accordion
      type="single"
      collapsible
      value={open ? ADVANCED : ""}
      onValueChange={(value) => setOpen(value === ADVANCED)}
      className="border-border-soft w-full border-y text-sm"
    >
      <AccordionItem value={ADVANCED}>
        <AccordionTrigger className="text-muted-foreground hover:text-foreground py-3 font-normal hover:no-underline">
          Advanced
        </AccordionTrigger>
        <AccordionContent className="flex items-start justify-between gap-4 pb-3">
          {/* Its words keep a line short enough to read. */}
          <div className="grid max-w-prose gap-1">
            <span id={labelId} className="font-medium">
              Allow over plain HTTP
            </span>
            <p id={hintId} className="text-muted-foreground">
              Lets the gateway send this service to its hosts over http://, not
              only https://. Off by default: over plain HTTP the value crosses
              the network unencrypted. Turn it on only for a host that has no
              HTTPS, on a network you trust.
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
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
};
