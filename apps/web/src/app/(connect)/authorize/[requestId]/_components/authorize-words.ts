import type { McpApp } from "@/lib/api/v2-mcp";
import { AUTHORIZE_PREVIEW } from "@/lib/link-previews";
import type { SessionEndChoice } from "@/lib/screens/sessions/session-ends";

/** An app OneCLI knows has a name of ours. Any other is only the web
 *  address it proved, which is no name to say in a sentence. */
export const isKnownApp = (app: McpApp): boolean => app.id !== "other";

/** The app in a sentence: "ChatGPT", or "this app" for one OneCLI does
 *  not know. */
const appWord = (app: McpApp): string =>
  isKnownApp(app) ? app.name : "this app";

/** The page's heading: "Connect ChatGPT to OneCLI". An app OneCLI does not
 *  know is not named here, since its name is its own claim: the heading is
 *  then the tab's title, "Connect a chat app to OneCLI". */
export const connectTitle = (app: McpApp): string =>
  `${isKnownApp(app) ? `Connect ${app.name}` : AUTHORIZE_PREVIEW.title} to OneCLI`;

/** "Sends you back to chatgpt.com": where the browser goes after the
 *  answer. */
export const SENDS_YOU_BACK_TO = "Sends you back to";

/** On the card of an app OneCLI does not know. */
export const UNKNOWN_APP_CAUTION =
  "OneCLI does not know this app. All it proved is its web address, so check that address before you approve.";

/** Under Deny and Approve: the one thing to be sure of. */
export const onlyIfYouStartedIt = (app: McpApp): string =>
  `Only approve if you started this from ${appWord(app)} yourself.`;

/** The request names a vault this person cannot use. */
export const VAULT_NOT_YOURS =
  "This request is for a vault you cannot use. Sign in with the account that uses that vault, or deny the request.";

/** The person is in no organization, so has no vault to give. */
export const NO_ORGANIZATION =
  "You have no vault to connect yet. Make one in OneCLI first.";

/** Nothing is ticked. */
export const PICK_A_SERVICE = "Pick at least one service.";

/** Where the Ends field starts: a chat app stays connected for weeks. */
export const STARTING_END: SessionEndChoice = "30d";

/** Under "When I end it", in this page's words. */
export const NO_END_NOTE = "It stays connected until someone ends it.";

/** The request never existed, ran out, or was answered already. The app's
 *  name is not known then. */
export const REQUEST_OVER = {
  title: "This sign-in request is over",
  words: "Go back to the app and connect again.",
} as const;

/** The app did not pass its check. The words under it are the API's. */
export const APP_NOT_CHECKED = "This app could not be checked";
