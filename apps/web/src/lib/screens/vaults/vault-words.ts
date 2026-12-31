import { agoOf } from "@/lib/screens/sessions/session-words";

const count = (n: number, one: string, many: string): string =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** "5 services · 2 active sessions": the sessions that work now, in the
 *  vault Overview's word. */
export const vaultCounts = (vault: {
  serviceCount: number;
  sessionCount: number;
}): string =>
  `${count(vault.serviceCount, "service", "services")} · ${count(vault.sessionCount, "active session", "active sessions")}`;

/** "Used 2 minutes ago", or "Not used yet". */
export const vaultUsedWords = (
  lastUsedAt: string | null,
  now: number = Date.now(),
): string => {
  if (lastUsedAt === null) return "Not used yet";
  const ago = agoOf(lastUsedAt, now);
  return ago === "" ? "Not used yet" : `Used ${ago}`;
};

/** A name compared as a person reads it: trimmed, any case. */
const nameKey = (name: string): string => name.trim().toLocaleLowerCase();

/** The vault in `taken` that already has `name` (any case), as it is
 *  written there, or null. An empty name matches none. */
export const sameNamedVault = (
  name: string,
  taken: Iterable<string>,
): string | null => {
  const key = nameKey(name);
  if (key === "") return null;
  for (const other of taken) if (nameKey(other) === key) return other.trim();
  return null;
};

/**
 * `name` when no vault in `taken` has it, else the first free of
 * "Name 2", "Name 3" and on. Two vaults may share a name, so this is
 * only what "New vault" suggests.
 */
export const freeVaultName = (
  name: string,
  taken: Iterable<string>,
): string => {
  const used = new Set([...taken].map(nameKey));
  const base = name.trim();
  if (!used.has(nameKey(base))) return base;
  let n = 2;
  while (used.has(nameKey(`${base} ${n}`))) n += 1;
  return `${base} ${n}`;
};
