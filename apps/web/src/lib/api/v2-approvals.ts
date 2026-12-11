import type { z } from "zod";
import type {
  approvalDecidedSchema,
  approvalDecisionBodySchema,
  approvalListSchema,
  approvalSchema,
} from "@onecli/api/lib/openapi/approvals";
import { v2Get, v2Patch } from "./v2-client";

/** A request the gateway holds for a person's answer (`/v2/approvals`). */
export type V2Approval = z.infer<typeof approvalSchema>;
export type V2ApprovalList = z.infer<typeof approvalListSchema>;
export type V2ApprovalDecided = z.infer<typeof approvalDecidedSchema>;

/**
 * Approve or deny this one request, or `always_allow`: let it through and
 * set the tool it uses to allow on its service, so that tool is not held
 * again. The API offers that only for a request whose row names a
 * `serviceId` and a `tool`, and only to an admin or the owner.
 */
export type V2ApprovalDecision = z.infer<
  typeof approvalDecisionBodySchema
>["decision"];

/** The waiting requests on one vault, or on every vault the person uses. */
export const list = (vault: string | null): Promise<V2ApprovalList> => {
  const query = vault ? `?${new URLSearchParams({ vault })}` : "";
  return v2Get<V2ApprovalList>(`/approvals${query}`);
};

/** Answers one waiting request on its vault (`PATCH /v2/approvals/{id}`). */
export const decide = (
  approval: Pick<V2Approval, "id" | "vaultId">,
  decision: V2ApprovalDecision,
): Promise<V2ApprovalDecided> =>
  v2Patch<V2ApprovalDecided>(`/approvals/${encodeURIComponent(approval.id)}`, {
    decision,
    vault: approval.vaultId,
  });
