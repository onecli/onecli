"use client";

import { Loader2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useLlmKeyRests, useWakeLlmKey } from "@/hooks/use-llm-key-rests";
import type { Service } from "@/lib/api/v2-services";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { restReasonSentence, restingUntil } from "./llm-rest-words";
import { serviceWriteProblem } from "./service-writes";

export interface ServiceRestProps {
  service: Pick<Service, "id" | "kind" | "name" | "vaultId">;
}

/**
 * The top of an LLM key's Details while it rests: until when, why, that
 * agents get the next key meanwhile, and Wake now. Nothing for another
 * kind, for a key that is not resting, or while the rests cannot be read.
 */
export const ServiceRest = ({ service }: ServiceRestProps) => {
  const isLlmKey = service.kind === "llm_key";
  const { rests } = useLlmKeyRests(service.vaultId, isLlmKey);
  const wake = useWakeLlmKey(service.vaultId);
  const rest = isLlmKey ? rests.get(service.id) : undefined;
  if (!rest) return null;
  const reason = restReasonSentence(rest.reason);
  const problem = wake.isError ? serviceWriteProblem(wake.error, "wake") : null;

  return (
    <div className="bg-card flex flex-col gap-3 border px-4 py-3 text-sm sm:flex-row sm:items-start">
      <div className="grid min-w-0 flex-1 gap-1">
        <p>
          <span className="font-medium">{restingUntil(rest.until)}.</span>{" "}
          <span className="text-muted-foreground">
            {reason ? `${reason} ` : ""}Agents get the next key until then.
          </span>
        </p>
        {problem ? (
          <p role="alert" className="text-destructive">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
      </div>
      <Button
        variant="outline"
        size="sm"
        className="self-start pointer-coarse:h-11"
        disabled={wake.isPending}
        onClick={() =>
          wake.mutate({ serviceId: service.id, name: service.name })
        }
      >
        {wake.isPending ? (
          <>
            <Loader2 className="animate-spin" aria-hidden="true" />
            Waking...
          </>
        ) : (
          "Wake now"
        )}
      </Button>
    </div>
  );
};
