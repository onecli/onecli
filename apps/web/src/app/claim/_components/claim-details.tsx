"use client";

import { useId } from "react";
import { ChevronDown } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@onecli/ui/components/collapsible";
import type { App } from "@/lib/api/v2-apps";
import type { SignupClaim } from "@/lib/api/v2-signups";
import { Fact } from "@/lib/components/fact";
import { dateLabel } from "@/lib/screens/dates";
import { AskedService } from "@/lib/screens/services/asked-service";
import { DETAILS_LABEL, NAMES_NOTE, agentKind } from "./claim-words";

export interface ClaimDetailsProps {
  signup: SignupClaim;
  /** The catalogue, once the person is signed in: an asked app then shows
   *  its name and mark. */
  apps?: readonly App[];
}

/**
 * What the agent says of itself, folded away: the page asks only for the
 * code and the choices, and a person who wants more opens this. Inside:
 * the agent's name and kind, since when and until when, the one
 * address the sign-up answers to, and what it asks the person to connect.
 *
 * The names are the agent's own words and nothing checked them. They are
 * drawn as text, under a term, in no heading and never as a link, with a
 * line that says the agent chose them.
 */
export const ClaimDetails = ({ signup, apps }: ClaimDetailsProps) => {
  const servicesLabelId = useId();
  const named = Boolean(signup.name || signup.kind);
  return (
    <Collapsible className="border-b">
      <CollapsibleTrigger
        type="button"
        className="group text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-h-11 w-full items-center justify-between gap-3 px-5 text-sm transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-inset motion-reduce:transition-none"
      >
        {DETAILS_LABEL}
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden motion-safe:data-[state=closed]:animate-collapsible-up motion-safe:data-[state=open]:animate-collapsible-down motion-reduce:animate-none">
        <div className="flex min-w-0 flex-col px-5 pb-4">
          <dl className="divide-y border-t text-sm">
            {signup.name ? (
              <Fact
                term="Name"
                className="font-medium wrap-anywhere"
                translate="no"
              >
                {signup.name}
              </Fact>
            ) : null}
            {signup.kind ? (
              <Fact
                term="Agent"
                className="font-medium wrap-anywhere"
                translate="no"
              >
                {agentKind(signup.kind)}
              </Fact>
            ) : null}
            <Fact term="Asked">{dateLabel(signup.createdAt)}</Fact>
            {signup.expiresAt ? (
              <Fact term="Expires">{dateLabel(signup.expiresAt)}</Fact>
            ) : null}
            {signup.email ? (
              <Fact term="Only for" className="wrap-anywhere" translate="no">
                {signup.email}
              </Fact>
            ) : null}
          </dl>
          {named ? (
            <p className="text-muted-foreground text-xs">{NAMES_NOTE}</p>
          ) : null}

          {signup.services.length > 0 ? (
            <div className="mt-4 flex flex-col gap-3 border-t pt-3">
              <p id={servicesLabelId} className="text-muted-foreground text-sm">
                Wants to connect
              </p>
              <ul
                aria-labelledby={servicesLabelId}
                className="flex flex-col gap-2"
              >
                {signup.services.map((service) => (
                  <li key={`${service.kind}:${service.name}`}>
                    <AskedService service={service} apps={apps} />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};
