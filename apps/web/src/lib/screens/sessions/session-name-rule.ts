import { V2ApiError } from "@/lib/api/v2-client";
import { isNotYours, requestIdOf } from "@/lib/screens/refusals";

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

/**
 * Why a rename failed, under the name field: the panel's heading and a
 * row's Rename say the same. A refusal we can explain is its words alone.
 * Only a failure we cannot explain carries its request id, to quote when
 * asking for help. A name is a label, never taken: two sessions may share
 * one.
 */
export const renameProblem = (
  error: unknown,
): { message: string; requestId: string | null } => {
  const known = (message: string) => ({ message, requestId: null });
  if (isNotYours(error))
    return known(
      "This session is no longer here, or you can no longer use its vault.",
    );
  if (error instanceof V2ApiError && error.status === 409)
    return known("This session is over, so its name cannot change.");
  if (error instanceof V2ApiError && error.status === 422)
    return known(error.message);
  return {
    message: "Could not rename the session. Try again.",
    requestId: requestIdOf(error),
  };
};
