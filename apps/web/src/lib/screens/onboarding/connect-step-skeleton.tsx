import { pinnedOrigins } from "@private/browser-auth";
import { buildConnectPrompt, HOSTED_API_ORIGIN } from "./connect-prompt";
import { PromptPlaceholder } from "./prompt-placeholder";

/** A default install's API, where a self-host's own address will go. */
const DEFAULT_SELF_HOST_API_ORIGIN = "http://localhost:10256";

/**
 * The prompt the placeholder is drawn from. Only the browser knows the
 * address (see `ConnectStep`), so it stands in: the hosted API on a build
 * that pins its origins, where the prompt names no address, and a default
 * install's on every other. It is baked into the build, so the server and
 * the browser draw the same placeholder. Both origins are valid, so it
 * is never empty.
 */
const PROMPT_SHAPE =
  buildConnectPrompt(
    pinnedOrigins ? HOSTED_API_ORIGIN : DEFAULT_SELF_HOST_API_ORIGIN,
  ) ?? "";

/** The connect prompt before it can be shown, drawn from its own words
 *  so the box keeps its height when the prompt fills in, on a phone as
 *  on the Overview's narrow card. */
export const ConnectStepSkeleton = () => (
  <PromptPlaceholder shape={PROMPT_SHAPE} />
);
