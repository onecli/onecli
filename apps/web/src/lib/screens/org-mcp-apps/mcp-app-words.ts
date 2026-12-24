import type { OrgMcpApp, OrgMcpAppChange } from "@/lib/api/v2-mcp";

/** The tab's line: what the switches are for. */
export const MCP_APPS_LINE =
  "Choose which chat apps people may connect to this organization's vaults. A person still approves each connection themselves.";

/** Under "Other apps": what the switch lets in. */
export const OTHER_APPS_LINE =
  "Any chat app that proves who it is by a web address. OneCLI does not know these apps.";

/** Under the switches, for a person who can read them and not change
 *  them. */
export const ADMINS_CHANGE_THESE = "Only an admin can change these.";

/** "1 connection", "3 connections". */
const connections = (count: number): string =>
  `${count.toLocaleString()} ${count === 1 ? "connection" : "connections"}`;

/** The toast after a switch: what changed, and how many connections an
 *  app that was turned off lost. */
export const appSwitchedWords = ({
  name,
  allowed,
  endedSessionCount,
}: OrgMcpAppChange): string => {
  if (allowed) return `${name} turned on`;
  return endedSessionCount > 0
    ? `${name} turned off. ${connections(endedSessionCount)} ended.`
    : `${name} turned off`;
};

/** The confirm before an app is turned off. */
export const turnOffWords = ({
  name,
}: Pick<OrgMcpApp, "name">): { title: string; body: string } => ({
  title: `Turn off ${name}?`,
  body: `This ends every connection from ${name} to this organization's vaults. After you turn it back on, each person has to connect again.`,
});
