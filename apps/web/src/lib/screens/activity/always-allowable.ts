import type { V2Approval } from "@/lib/api/v2-approvals";

/** A waiting request that Always allow can answer: it names the tool of
 *  an app it uses, and the service that tool is on. */
export type AlwaysAllowable = V2Approval & { serviceId: string; tool: string };

/** Whether the API's row offers Always allow (`serviceId` and `tool`).
 *  Never a request OneCLI could not keep (`commandOnly`): its answers are
 *  Approve the command and Deny, and the API refuses any other. */
export const canAlwaysAllow = (
  approval: V2Approval,
): approval is AlwaysAllowable =>
  !approval.commandOnly &&
  approval.serviceId !== null &&
  approval.tool !== null;
