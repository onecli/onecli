import type { V2Approval } from "@/lib/api/v2-approvals";

/**
 * A waiting request that came from a command (`onecli exec -- <command>`),
 * in the person's words. The approve page's card, the bell and the
 * Activity page's waiting box say the same thing.
 *
 * The command is text the agent wrote, and it may hold private text: it is
 * drawn as plain text where the person answers, and goes nowhere else (no
 * toast, no log, no event).
 */

/** A waiting request that names the command it came from. */
export type WithCommand = V2Approval & { command: string };

/** Whether the request can be answered by approving its command. */
export const hasCommand = (approval: V2Approval): approval is WithCommand =>
  approval.command !== null;

/** Above the command. */
export const COMMAND_LABEL = "Command, as the agent gave it";

/** The lesser answer, and what it says while it is on its way. */
export const APPROVE_THE_COMMAND = "Approve the command";
export const APPROVING_THE_COMMAND = "Approving the command…";

/** Over the answers of a request OneCLI could not keep (`commandOnly`):
 *  why there is no Approve, and what approving the command does. */
export const COULD_NOT_KEEP =
  "OneCLI could not keep this request, so it cannot send it for the agent. Approve the command, and the agent runs it again.";

/** The request's place once its command was approved. */
export const COMMAND_APPROVED = "Command approved";

/** Under the answers: what approving the command lets through. A request
 *  that only reads, as the API says of it (`commandReadsOnly`, never its
 *  method: a Git download is a POST that reads, and some GETs act), covers
 *  the command's reads alone, and the first change asks again. It names no
 *  host: the approval covers the request's service, and one service can
 *  serve more than one address. */
export const approveCommandWords = ({
  commandReadsOnly,
}: Pick<V2Approval, "commandReadsOnly">): string =>
  `Approve the command lets this agent run it once: its ${
    commandReadsOnly ? "reads" : "calls"
  } that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.`;

/** After approving the command of a request OneCLI kept: the request was
 *  not sent, and the agent runs the command again. */
export const canRunItOnce = (agent: string): string =>
  `${agent} can run it once. Nothing was sent yet.`;

/** After approving the command of a request that waits on its open
 *  connection: that request is sent, and the run goes on. */
export const canFinishThisRun = (agent: string): string =>
  `${agent} can finish this run of it. This request goes out now.`;
