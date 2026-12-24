import { hostMatches } from "../../lib/path-match";
import { getAppPermissionDefinitions } from "./index";

/**
 * Whether a GET sent to `host` could change data.
 *
 * On most services a GET only reads. On a few apps it can write or run code
 * (the catalog's `getCanWrite`: AWS runs any Action as a GET), so a caller
 * that promises to only read must not send a GET there. The MCP `read` tool
 * makes that promise to the chat app, which may then run it without asking
 * the person.
 *
 * The host alone decides, whichever service the call uses: a key a person
 * typed for such a host reaches the same API as the app's own credential.
 */
export const getMayChangeData = (host: string): boolean =>
  getAppPermissionDefinitions().some((definition) =>
    definition.getCanWrite?.hosts.some((pattern) => hostMatches(host, pattern)),
  );
