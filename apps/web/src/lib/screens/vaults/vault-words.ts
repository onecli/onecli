import { agoOf } from "@/lib/screens/agents/agent-words";

const count = (n: number, one: string, many: string): string =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "5 items · 2 agents". */
export const vaultCounts = (vault: {
  itemCount: number;
  agentCount: number;
}): string =>
  `${count(vault.itemCount, "item", "items")} · ${count(vault.agentCount, "agent", "agents")}`;

/** "Used 2 minutes ago", or "Not used yet". */
export const vaultUsedWords = (
  lastUsedAt: string | null,
  now: number = Date.now(),
): string => {
  if (lastUsedAt === null) return "Not used yet";
  const ago = agoOf(lastUsedAt, now);
  return ago === "" ? "Not used yet" : `Used ${ago}`;
};
