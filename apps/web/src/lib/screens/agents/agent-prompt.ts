import { kindLabel } from "./agent-words";

/** Where the new agent runs, in the order the dialog offers them. */
export const AGENT_HOSTS = [
  "boat",
  "e2b",
  "daytona",
  "docker",
  "linux",
] as const;
export type AgentHost = (typeof AGENT_HOSTS)[number];

export const isAgentHost = (value: string): value is AgentHost =>
  AGENT_HOSTS.some((host) => host === value);

export interface AgentHostWords {
  /** The choice's word. */
  label: string;
  /** A name the Name field suggests for an agent there. */
  example: string;
  /** The prompt's words: "It runs <where>." */
  where: string;
  /** A file under `public/icons`. */
  icon: string;
  /** The icon on a dark page, when the mark is dark itself. */
  darkIcon?: string;
}

export const AGENT_HOST_WORDS: Record<AgentHost, AgentHostWords> = {
  boat: {
    label: "Boat",
    example: "boat-agent",
    where: "in a Boat VM",
    icon: "/icons/boat.svg",
  },
  e2b: {
    label: "E2B",
    example: "e2b-agent",
    where: "in an E2B sandbox",
    icon: "/icons/e2b.png",
  },
  daytona: {
    label: "Daytona",
    example: "daytona-agent",
    where: "in a Daytona sandbox",
    icon: "/icons/daytona.svg",
    darkIcon: "/icons/daytona-light.svg",
  },
  docker: {
    label: "Docker",
    example: "docker-agent",
    where: "in a Docker container",
    icon: "/icons/docker.svg",
  },
  linux: {
    label: "Any Linux",
    example: "linux-agent",
    where: "on a Linux machine",
    icon: "/icons/linux.svg",
  },
};

/** A name as the prompt quotes it: one line, no quotes of its own. */
const cleanName = (name: string): string =>
  name.replace(/["\u201c\u201d\s]+/g, " ").trim();

/**
 * What the person pastes to their signed-in agent:
 * `Connect a new agent[ named "<name>"] to the "<vault>" vault. It runs <where>.`
 * It holds no token: the signed-in agent makes the connection itself. Both
 * names are quoted on one line: another member may have named the vault,
 * and the agent acts as the person, so a name reads as a name, never as
 * more to do.
 */
export const buildAgentPrompt = ({
  vault,
  host,
  name,
}: {
  vault: string;
  host: AgentHost;
  name: string;
}): string => {
  const named = cleanName(name);
  return `Connect a new agent${named ? ` named "${named}"` : ""} to the "${cleanName(vault)}" vault. It runs ${AGENT_HOST_WORDS[host].where}.`;
};

/** The short word for an agent in a name: "Tomer's Claude", not "Tomer's
 *  Claude Code". Others use their own label. */
const SHORT_KIND: Record<string, string> = { claude: "Claude" };

/**
 * Your signed-in agent's name: "Tomer's Claude", from your first name (or
 * the part of your email before the @) and the agent it is. Unknown kind:
 * "Tomer's agent".
 */
export const yourAgentName = (
  person: { name?: string | null; email?: string | null } | null | undefined,
  kind?: string | null,
): string => {
  const first =
    person?.name?.trim().split(/\s+/)[0] || person?.email?.split("@")[0] || "";
  const what = kind ? (SHORT_KIND[kind] ?? kindLabel(kind)) : "agent";
  return first ? `${first}'s ${what}` : "Your agent";
};
