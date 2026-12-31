/**
 * The chat apps OneCLI knows over MCP. An app says which one it is by its
 * client id: the https address of the identity document it publishes (a
 * Client ID Metadata Document). The address is the proof. OneCLI reads the
 * document from it and sends a person back only to an address the document
 * lists (`client-document.ts`), so nobody but the owner of the address can
 * finish a sign-in under it.
 *
 * Every other app is `other`. An organization turns each app on and off
 * (`services/mcp-app-service.ts`): the known ones start on, `other` off.
 */

export const MCP_APP_IDS = [
  "chatgpt",
  "claude",
  "claude-code",
  "codex",
  "cursor",
  "muse",
  "vscode",
  "other",
] as const;
/** Which app, in OneCLI's own words. Not the app's client id. */
export type McpAppId = (typeof MCP_APP_IDS)[number];

export const OTHER_MCP_APP = "other" satisfies McpAppId;

interface KnownApp {
  id: Exclude<McpAppId, typeof OTHER_MCP_APP>;
  name: string;
  /** True for a client id of this app. */
  owns: (clientId: string) => boolean;
}

const is =
  (address: string) =>
  (clientId: string): boolean =>
    clientId === address;

const matches =
  (pattern: RegExp) =>
  (clientId: string): boolean =>
    pattern.test(clientId);

/**
 * ChatGPT and Codex each have two client ids, and OpenAI publishes the
 * document at both. One address is for a server that names itself in its
 * sign-in answers (`iss`), as this one does. The other has the connection's
 * own id in the path: ChatGPT sends it to a server that leaves `iss` out,
 * and Codex 0.148 to 0.150 send it to this one too. Both are taken. The id
 * is one segment of the path: a `?` or `#` in it would end the path there.
 */
const CHATGPT_CLIENT_ID =
  /^https:\/\/chatgpt\.com\/oauth\/(?:[^/?#]+\/)?client\.json$/;
const CODEX_CLIENT_ID =
  /^https:\/\/chatgpt\.com\/oauth\/codex\/(?:[^/?#]+\/)?client\.json$/;

/**
 * In order: the first that owns a client id names it. Codex comes before
 * ChatGPT, whose pattern would take Codex's one address too.
 */
const KNOWN_APPS: readonly KnownApp[] = [
  {
    id: "codex",
    name: "Codex",
    owns: matches(CODEX_CLIENT_ID),
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    owns: matches(CHATGPT_CLIENT_ID),
  },
  {
    id: "claude",
    name: "Claude",
    owns: is("https://claude.ai/oauth/mcp-oauth-client-metadata"),
  },
  {
    id: "claude-code",
    name: "Claude Code",
    owns: is("https://claude.ai/oauth/claude-code-client-metadata"),
  },
  {
    // One client id for Grok Bot, the Cursor editor and its cloud agents:
    // the document names all their return addresses, and itself "Cursor".
    id: "cursor",
    name: "Grok Bot and Cursor",
    owns: is("https://cursor.com/oauth/mcp-client.json"),
  },
  {
    // Muse publishes no identity document. It asks the person for a client
    // id, and OneCLI publishes this one for it: it lists Muse's own return
    // address and no other.
    id: "muse",
    name: "Muse",
    owns: is("https://onecli.sh/oauth/muse-client.json"),
  },
  {
    id: "vscode",
    name: "VS Code",
    owns: is("https://vscode.dev/oauth/client-metadata.json"),
  },
];

/** What a person reads for `other`, in a list of apps. */
const OTHER_APPS_NAME = "Other apps";

/** The app a client id belongs to. */
export const mcpAppOf = (clientId: string): McpAppId =>
  KNOWN_APPS.find((app) => app.owns(clientId))?.id ?? OTHER_MCP_APP;

/** An app's name in a list of apps: `Other apps` for the rest. */
export const mcpAppName = (id: McpAppId): string =>
  KNOWN_APPS.find((app) => app.id === id)?.name ?? OTHER_APPS_NAME;

/** The host of a client id, or the id itself when it is not an address. */
const hostOf = (clientId: string): string =>
  URL.canParse(clientId) ? new URL(clientId).host : clientId;

/** One app as a person reads it: which of ours it is, and what to call it. */
export interface McpAppLabel {
  id: McpAppId;
  /** Our name for a known app. For any other, the host of its client id:
   *  the one thing about it that is proved. */
  name: string;
}

export const mcpAppLabelOf = (clientId: string): McpAppLabel => {
  const id = mcpAppOf(clientId);
  return {
    id,
    name: id === OTHER_MCP_APP ? hostOf(clientId) : mcpAppName(id),
  };
};
