import { V2ApiError } from "@/lib/api/v2-client";

/** The API's longest session name. */
export const SESSION_NAME_MAX = 64;

/**
 * Why a name cannot be a session's, or null when it can. The API checks
 * the same rule, and its answer wins. `optional`: an empty name is fine
 * (a new session, which the server then names).
 */
export const sessionNameProblem = (
  raw: string,
  { optional = false }: { optional?: boolean } = {},
): string | null => {
  const name = raw.trim();
  if (name === "") return optional ? null : "Give the session a name.";
  if (name.length > SESSION_NAME_MAX)
    return `Use at most ${SESSION_NAME_MAX} characters.`;
  // Control characters: the API refuses them too.
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0))
      return "Use letters, digits, spaces and punctuation only.";
  }
  return null;
};

/** Under the name field, when a session on the vault that is not over
 *  (live or paused) has the name. */
export const SESSION_NAME_TAKEN =
  "An agent session on this vault that is not over already has this name. Use another.";

/**
 * Whether the API refused a name as taken. Read from the refusal's
 * details (`issue: "name_taken"` on `name`), never from its sentence.
 */
export const isSessionNameTaken = (error: unknown): boolean =>
  error instanceof V2ApiError &&
  error.details.some((detail) => detail.issue === "name_taken");
