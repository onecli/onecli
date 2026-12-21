import { SESSION_KINDS, type SessionKind } from "../session-words";

/**
 * The agents My computer offers, in its order: each with the command
 * `onecli run` starts it by. Cursor's CLI is `agent`.
 */
export interface ComputerAgent {
  id: string;
  command: string;
  /** Its name and mark, as the sessions list shows them. */
  kind: SessionKind;
}

export const COMPUTER_AGENTS: readonly ComputerAgent[] = [
  { id: "claude", command: "claude", kind: SESSION_KINDS.claude },
  { id: "codex", command: "codex", kind: SESSION_KINDS.codex },
  { id: "cursor", command: "agent", kind: SESSION_KINDS.cursor },
  { id: "opencode", command: "opencode", kind: SESSION_KINDS.opencode },
];

/** The choice for any other agent: the person types its command. */
export const OTHER_AGENT = "other";

/** What the Other agent's command reads until the person types one. */
export const OTHER_AGENT_COMMAND = "my-agent";

/**
 * The one line that starts the agent through OneCLI on a signed-in
 * computer: `onecli run` starts a session as the device, for the
 * services named (all of them when `services` is null), and ends it when
 * the agent exits.
 */
export const runCommand = ({
  vault,
  services,
  command,
}: {
  vault: string;
  services: readonly string[] | null;
  command: string;
}): string =>
  `onecli run --vault ${vault}${services ? ` --services ${services.join(",")}` : ""} -- ${command}`;
