import { agoOf } from "@/lib/screens/sessions/session-words";

const count = (n: number, one: string, many: string): string =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "5 services · 2 sessions". */
export const vaultCounts = (vault: {
  serviceCount: number;
  sessionCount: number;
}): string =>
  `${count(vault.serviceCount, "service", "services")} · ${count(vault.sessionCount, "session", "sessions")}`;

/** "Used 2 minutes ago", or "Not used yet". */
export const vaultUsedWords = (
  lastUsedAt: string | null,
  now: number = Date.now(),
): string => {
  if (lastUsedAt === null) return "Not used yet";
  const ago = agoOf(lastUsedAt, now);
  return ago === "" ? "Not used yet" : `Used ${ago}`;
};
