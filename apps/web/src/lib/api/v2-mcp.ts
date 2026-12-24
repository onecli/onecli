import type {
  McpAuthorization,
  McpAuthorizationDecided,
  McpAuthorizationDecision,
} from "@onecli/api/lib/openapi/mcp-authorizations";
import type {
  OrgMcpApp,
  OrgMcpAppChange,
} from "@onecli/api/lib/openapi/org-mcp-apps";
import { inOrganization } from "./in-organization";
import { v2Get, v2Page, v2Patch, type V2Page } from "./v2-client";

export type { McpAuthorization, OrgMcpApp, OrgMcpAppChange };

/**
 * Chat apps over MCP, the person's side. A chat app asks to connect to a
 * vault and sends its person to the dashboard (`/authorize/<id>`), where
 * they read the request and approve or deny it. An organization says
 * which chat apps may connect at all.
 *
 * No answer here holds a key. An approval answers the app's own address
 * to send the browser to, with a code on it that works once.
 */

/** A chat app, as an answer names it: which one, and its name. */
export type McpApp = McpAuthorization["app"];

/** What an approval gives the app: the vault, the services and the end. */
export type McpApproval = Omit<
  Extract<McpAuthorizationDecision, { decision: "approve" }>,
  "decision"
>;

const authorizationPath = (id: string): string =>
  `/mcp-authorizations/${encodeURIComponent(id)}`;

/** The request a link names. A request that is over answers 404. */
export const authorization = (id: string): Promise<McpAuthorization> =>
  v2Get<McpAuthorization>(authorizationPath(id));

/** Refuses the app. It needs no organization. */
export const deny = (id: string): Promise<McpAuthorizationDecided> =>
  v2Patch<McpAuthorizationDecided>(authorizationPath(id), {
    decision: "deny",
  } satisfies McpAuthorizationDecision);

/**
 * Lets the app use one vault. The page has no organization in its URL, so
 * the call names the vault's (`inOrganization`, which refuses an empty
 * one).
 */
export const approve = (
  id: string,
  approval: McpApproval,
  organizationId: string,
): Promise<McpAuthorizationDecided> =>
  v2Patch<McpAuthorizationDecided>(
    authorizationPath(id),
    { decision: "approve", ...approval } satisfies McpAuthorizationDecision,
    inOrganization(organizationId),
  );

/**
 * Every chat app and whether it may connect, in one page: the list is
 * short and fixed. `organizationId`: the organization to read, where the
 * URL names none (the page that approves a connection).
 */
export const apps = (organizationId?: string): Promise<V2Page<OrgMcpApp>> =>
  v2Page<OrgMcpApp>(
    "/org/mcp-apps",
    {},
    // Left out: the page's own organization. Named: that one, and an
    // empty name is refused, never read as "the page's".
    organizationId === undefined ? undefined : inOrganization(organizationId),
  );

/** Lets one chat app connect to the organization's vaults, or stops it.
 *  Stopping it ends the agent sessions it started. */
export const setApp = (
  id: OrgMcpApp["id"],
  allowed: boolean,
): Promise<OrgMcpAppChange> =>
  v2Patch<OrgMcpAppChange>(`/org/mcp-apps/${encodeURIComponent(id)}`, {
    allowed,
  });
