"use client";

import { Button } from "@onecli/ui/components/button";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useServicePermissions } from "@/hooks/use-services";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import { alwaysAllowLabel } from "./activity-words";
import type { AlwaysAllowable } from "./always-allowable";

export interface AlwaysAllowButtonProps {
  /** A waiting request that names the tool it uses and its service. */
  approval: AlwaysAllowable;
  /** It no longer waits: the button stays, and takes no press. */
  over: boolean;
  /** The shared answer mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
}

/**
 * The third answer to a waiting request: let it through, and set the tool
 * it uses to Always allow on its service, so agent sessions are not held
 * for that tool again. The button names the tool, read from the service's
 * permissions, and is drawn once: while that read is on its way a box of
 * its height holds its place, so the button does not change its words and
 * its width under the pointer. With no name to give (the read failed, or
 * the list does not hold the tool) it says "this tool". Drawn only for a person who may use it (the row asks
 * `useCanAlwaysAllow`). The API decides again: a refusal is said in a toast.
 */
export const AlwaysAllowButton = ({
  approval,
  over,
  decide,
}: AlwaysAllowButtonProps) => {
  const permissions = useServicePermissions(approval.serviceId);
  const toolName = permissions.data?.tools.find(
    (tool) => tool.tool === approval.tool,
  )?.name;
  const busy =
    decide.isPending &&
    decide.variables?.approval.id === approval.id &&
    decide.variables.decision === "always_allow";
  if (permissions.isPending)
    return (
      <Skeleton
        className="h-7 w-40"
        role="status"
        aria-label="Loading the third answer"
      />
    );
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={over || decide.isPending}
      loading={busy}
      onClick={() => decide.mutate({ approval, decision: "always_allow" })}
    >
      {busy ? "Allowing…" : alwaysAllowLabel(toolName)}
    </Button>
  );
};
