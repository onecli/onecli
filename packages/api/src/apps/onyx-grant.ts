// What an Onyx key may do, as a connection keeps it.
//
// A key is not given permissions when it is connected: they come from the
// groups of its service account, or from the person and the scopes of a
// Personal Access Token, all set in Onyx. Onyx can be asked: "`GET
// /me/permissions` returns the caller's resolved permissions"
// (docs.onyx.app/developers/overview, "Checking what a token can do"). The
// permissions the app has tools for are kept in the connection's grant, so
// the dashboard can list only the tools the key can use. When Onyx does not
// say, nothing is kept and nothing is concluded.
//
// No server imports: `fetch` only.

import { asRecord } from "../lib/connection-display";
import type { OAuthPermission } from "./types";
import type { ToolScopes } from "./tool-scopes";

/** Onyx Cloud's API: the only Onyx the app calls. Self-hosted is not covered. */
export const ONYX_API_BASE = "https://cloud.onyx.app/api";

/** In a grant: Onyx was asked what the key may do, and answered. Without it
 *  the permissions below say nothing, whether they are there or not. */
export const ONYX_GRANT_CHECKED = "onyx:checked";

/** A permission in a grant, from the value Onyx names it by: `onyx:basic`. */
const onyxScope = (permission: string): string => `onyx:${permission}`;

/**
 * The permissions a tool can depend on, as Onyx's answer names them.
 * `read:connectors` is not set on its own in Onyx (a management permission
 * brings it), so it is kept in a grant and not described below.
 */
const KEPT = [
  "basic",
  "read:search",
  "read:chat",
  "write:chat",
  "read:connectors",
  "manage:connectors",
  "add:agents",
] as const;

type Kept = (typeof KEPT)[number];

/**
 * What a permission brings with it, in Onyx's words: `read:search`,
 * `read:chat` and `write:chat` are each one "which `basic` includes", Chat
 * Write "Includes Chat - Read", and "`manage:connectors` includes
 * `read:connectors`". Onyx says its answer has these "already expanded":
 * adding them again changes nothing then, and keeps a tool listed if not.
 */
const INCLUDES: Partial<Record<Kept, readonly Kept[]>> = {
  basic: ["read:search", "read:chat", "write:chat"],
  "write:chat": ["read:chat"],
  "manage:connectors": ["read:connectors"],
};

/** The same, by a grant's entries: what giving a missing one would add. */
export const ONYX_INCLUDES: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    Object.entries(INCLUDES).map(([permission, included]) => [
      onyxScope(permission),
      included.map(onyxScope),
    ]),
  );

/**
 * What a key can lack, named as Onyx's Admin Panel and token form name
 * them. Admin is not one of them: a key that holds it lacks nothing.
 */
export const ONYX_PERMISSIONS: OAuthPermission[] = [
  {
    scope: onyxScope("basic"),
    name: "Basic access",
    description: "Projects, own agents and own chat sessions",
    access: "write",
  },
  {
    scope: onyxScope("read:search"),
    name: "Search",
    description: "Search documents and read search history",
    access: "read",
  },
  {
    scope: onyxScope("read:chat"),
    name: "Read chats",
    description: "View chat sessions and messages",
    access: "read",
  },
  {
    scope: onyxScope("write:chat"),
    name: "Chat",
    description: "Create chat sessions and send messages",
    access: "write",
  },
  {
    scope: onyxScope("manage:connectors"),
    name: "Manage connectors",
    description: "Connectors, their indexing and ingested documents",
    access: "write",
  },
  {
    scope: onyxScope("add:agents"),
    name: "Create agents",
    description: "Create and delete agents",
    access: "write",
  },
];

/**
 * Each endpoint's reference page states the permission it needs. A tool
 * whose paths need different permissions is listed with any of them. Reading
 * who the key is needs none, and nothing is stated for listing agents and
 * document sets or for the MCP server: every key keeps those.
 */
export const ONYX_TOOL_SCOPES: ToolScopes = {
  tools: {
    get_me: [ONYX_GRANT_CHECKED],
    search: ["onyx:read:search"],
    search_history: ["onyx:read:search"],
    list_chat_sessions: ["onyx:read:chat"],
    list_agents: [ONYX_GRANT_CHECKED],
    list_document_sets: [ONYX_GRANT_CHECKED],
    list_connectors: ["onyx:read:connectors", "onyx:manage:connectors"],
    connector_indexing_status: ["onyx:manage:connectors"],
    list_ingested_documents: ["onyx:manage:connectors"],
    list_projects: ["onyx:basic"],
    chat: ["onyx:write:chat"],
    delete_chat_session: ["onyx:basic"],
    ingest_documents: ["onyx:manage:connectors"],
    delete_ingested_document: ["onyx:manage:connectors"],
    manage_connectors: ["onyx:manage:connectors"],
    update_connector: ["onyx:manage:connectors"],
    create_agent: ["onyx:add:agents"],
    update_agent: ["onyx:basic", "onyx:add:agents"],
    mcp_access: [ONYX_GRANT_CHECKED],
  },
};

/**
 * What a grant keeps of Onyx's answer: that it was asked, and the
 * permissions the app has tools for. `admin` "passes every check", so a key
 * that holds it holds them all.
 */
export const onyxGrantOf = (permissions: readonly string[]): string[] => {
  const held = new Set<string>(permissions);
  if (held.has("admin")) return [ONYX_GRANT_CHECKED, ...KEPT.map(onyxScope)];
  for (const permission of KEPT) {
    if (!held.has(permission)) continue;
    for (const included of INCLUDES[permission] ?? []) held.add(included);
  }
  return [
    ONYX_GRANT_CHECKED,
    ...KEPT.filter((permission) => held.has(permission)).map(onyxScope),
  ];
};

/**
 * Asks Onyx what a stored key may do. Null whenever Onyx does not say for
 * sure, and every tool is then listed:
 * - no answer in time, or one that is not the documented shape;
 * - a refusal. The call itself needs `basic`, so a service account in no
 *   group and a limited token may be refused, which says nothing of what
 *   else they hold;
 * - a Group Manager, who "holds their management permissions only inside
 *   those groups": the list does not say which calls those groups open.
 */
export const readOnyxGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  try {
    const key = credentials.apiKey ?? credentials.access_token;
    if (typeof key !== "string" || key.trim() === "") return null;
    const res = await fetch(`${ONYX_API_BASE}/me/permissions`, {
      headers: { Authorization: `Bearer ${key.trim()}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const answer = asRecord(await res.json());
    if (answer?.is_manager !== false) return null;
    const { permissions } = answer;
    if (!Array.isArray(permissions) || permissions.length === 0) return null;
    if (!permissions.every((p): p is string => typeof p === "string"))
      return null;
    return onyxGrantOf(permissions);
  } catch {
    return null;
  }
};
