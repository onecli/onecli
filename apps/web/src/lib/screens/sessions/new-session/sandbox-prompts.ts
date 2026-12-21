import {
  cleanOrigin,
  HOSTED_API_ORIGIN,
} from "@/lib/screens/onboarding/connect-prompt";
import type { DocsSection, Sandbox } from "../sandboxes";

/** Who creates the sandboxes: the person's coding agent, signed in, or a
 *  server or CI job, with an auth key. */
export type SandboxStarter = "agent" | "server";

const DOCS = "https://onecli.sh/docs";

const read = ({ page, follow }: DocsSection) =>
  `Use curl to read ${DOCS}/${page}.md, then follow ${follow}`;

/**
 * " My OneCLI API is at <api>." for a self-host, "" for the hosted API
 * (the CLI's default), and null for an address a prompt cannot carry
 * safely: the agent puts it in a shell.
 */
export const apiSentence = (apiOrigin: string): string | null => {
  const origin = cleanOrigin(apiOrigin);
  if (!origin) return null;
  return origin === HOSTED_API_ORIGIN ? "" : ` My OneCLI API is at ${origin}.`;
};

/**
 * What the person pastes into their coding agent: read the provider's
 * docs page and follow one section, for this vault and these services
 * (refs, or "all"). It holds no secret. A server's prompt says where the
 * auth key is, and that the agent never asks for it. Null: the API
 * address cannot be carried (`apiSentence`), or the sandbox has no
 * terminal path (Modal) and the agent was asked to take it.
 */
export const sandboxPrompt = ({
  sandbox,
  starter,
  vault,
  services,
  apiOrigin,
}: {
  sandbox: Sandbox;
  starter: SandboxStarter;
  vault: string;
  services: readonly string[] | null;
  apiOrigin: string;
}): string | null => {
  const api = apiSentence(apiOrigin);
  if (api === null) return null;
  const facts = `Vault: ${vault}. Services: ${services ? services.join(", ") : "all"}.`;
  if (starter === "agent") {
    if (!sandbox.terminal) return null;
    return `${read(sandbox.terminal)} to connect ${sandbox.one} to OneCLI for me.\n${facts}${api}`;
  }
  return `${read(sandbox.code)} so my code creates ${sandbox.each} with its own OneCLI session.\n${facts} It runs on a server or in CI, with its auth key in ONECLI_AUTH_KEY. Never ask me for the key.${api}`;
};
