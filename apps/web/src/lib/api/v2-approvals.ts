import type { z } from "zod";
import type {
  approvalDecidedSchema,
  approvalListSchema,
  approvalSchema,
} from "@onecli/api/lib/openapi/approvals";
import { v2Get, v2Patch } from "./v2-client";

/** A request the gateway holds for a person's answer (`/v2/approvals`). */
export type V2Approval = z.infer<typeof approvalSchema>;
export type V2ApprovalList = z.infer<typeof approvalListSchema>;
export type V2ApprovalDecided = z.infer<typeof approvalDecidedSchema>;

/** Approve or deny. `always_allow` stays the bell's (it changes a rule). */
export type V2ApprovalDecision = "approve" | "deny";

/** The waiting requests on one vault, or on every vault the person uses. */
export const list = (vault: string | null): Promise<V2ApprovalList> => {
  const query = vault ? `?${new URLSearchParams({ vault })}` : "";
  return v2Get<V2ApprovalList>(`/approvals${query}`);
};

/** Answers one waiting request on its vault. */
export const decide = (
  approval: Pick<V2Approval, "id" | "vaultId">,
  decision: V2ApprovalDecision,
): Promise<V2ApprovalDecided> =>
  v2Patch<V2ApprovalDecided>(`/approvals/${encodeURIComponent(approval.id)}`, {
    decision,
    vault: approval.vaultId,
  });
