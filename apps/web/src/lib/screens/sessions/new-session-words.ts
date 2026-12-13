import { V2ApiError } from "@/lib/api/v2-client";
import { isNotYours } from "@/lib/screens/refusals";

/** A name as a prompt quotes it: one line, no quotes of its own. */
const cleanName = (name: string): string =>
  name.replace(/["\u201c\u201d\s]+/g, " ").trim();

/**
 * What a person pastes to their own signed-in agent to have it start the
 * session instead: `Start an agent session on the "<vault>" vault.` It
 * holds no token. The vault's name is quoted on one line: another member
 * may have named the vault, so a name reads as a name, never as more to do.
 */
export const startSessionPrompt = (vaultName: string): string =>
  `Start an agent session on the "${cleanName(vaultName)}" vault.`;

/**
 * Why a start was refused, in words for the dialog. The API's own words
 * where they say what to do (the plan's limit, a field it refused, a
 * server that cannot make a token).
 */
export const startRefusalWords = (error: unknown): string => {
  if (error instanceof V2ApiError) {
    if (error.status === 404)
      return "A service you ticked is no longer in this vault, or you can no longer use the vault. Check the list and try again.";
    if (error.status === 409 || error.status === 422 || error.status === 503)
      return error.message;
  }
  if (isNotYours(error)) return "You can no longer use this vault.";
  return "Could not start the session. Try again.";
};
