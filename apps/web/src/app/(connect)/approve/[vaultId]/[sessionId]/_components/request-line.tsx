"use client";

import { useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@onecli/ui/components/collapsible";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { bareHost } from "@/lib/screens/activity/activity-words";
import { MethodWord } from "@/lib/screens/activity/method-word";
import { REQUEST_DETAILS } from "./approve-words";

export interface RequestLineProps {
  request: Pick<V2Approval["request"], "method" | "host" | "path">;
  /** The words above say what the call does, on what, in an app this build
   *  knows. Else this line is what the person decides on, and it starts
   *  open. */
  explained: boolean;
}

/**
 * The request itself, whole: method, host and path. Folded under the words
 * that explain it, and open when there are none. It wraps and is never cut.
 */
export const RequestLine = ({
  request: { method, host, path },
  explained,
}: RequestLineProps) => {
  // Null: the person has not opened or folded it.
  const [chosen, setChosen] = useState<boolean | null>(null);
  return (
    <Collapsible
      open={chosen ?? !explained}
      onOpenChange={setChosen}
      className="border-t"
    >
      <CollapsibleTrigger
        type="button"
        className="group text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-h-10 scroll-mb-40 w-full items-center gap-2 px-5 text-xs max-sm:px-4 transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-inset motion-reduce:transition-none pointer-coarse:min-h-11"
      >
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none"
        />
        {REQUEST_DETAILS}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p
          translate="no"
          className="text-muted-foreground pr-5 pb-3.5 pl-11 font-mono text-xs break-all"
        >
          <MethodWord method={method} /> {bareHost(host)}
          {path}
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
};
