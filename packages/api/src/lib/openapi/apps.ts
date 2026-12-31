import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { getApps } from "../../apps/registry";
import { resolveEnvAppCredentials } from "../../apps/resolve-credentials";
import type { AppDefinition } from "../../apps/types";
import { getOrgAppConfig } from "../../providers/org-app-config";
import { vaultAppFilter } from "../../providers";
import { assertVaultAccess } from "../../services/vault-service";
import { ServiceError } from "../../services/errors";
import { pageSchema } from "./cursor";
import { v2Route } from "./route";
import { errorJson } from "./errors";

/**
 * `/v2/apps`: the apps that can be connected, for the "Add service" picker.
 * The list is code, the same for every organization. One thing differs per
 * organization: whether an app that signs in with OAuth has an OAuth app
 * to sign in with.
 *
 * No answer carries a credential, a client id or the name of a server
 * setting: only whether the app is ready.
 */

const CONNECTIONS = [
  "oauth",
  "api_key",
  "credentials_import",
] as const satisfies readonly AppDefinition["connectionMethod"]["type"][];

const SETUPS = ["ready", "needs_setup"] as const;

export const appSchema = z
  .object({
    id: z.string().openapi({
      description: "The app's id, for example github. A service names it.",
    }),
    name: z.string(),
    description: z.string(),
    icon: z.string().openapi({
      description:
        "A path on the dashboard's own site, for example /icons/github.svg.",
    }),
    darkIcon: z.string().nullable().openapi({
      description: "The icon for a dark background. null: use icon.",
    }),
    connection: z.enum(CONNECTIONS).openapi({
      description:
        "How it connects: a sign-in with the app (oauth), a pasted key (api_key) or pasted account details (credentials_import).",
    }),
    database: z.boolean().openapi({
      description:
        "A database. Agents reach it with a database client through the gateway, not over HTTP.",
    }),
    setup: z.enum(SETUPS).openapi({
      description:
        "needs_setup: the app signs in with OAuth and this organization has no OAuth app for it yet. Otherwise ready.",
    }),
    available: z.boolean().openapi({
      description:
        "Whether the organization lets this vault connect the app. Always true without ?vault=, and in an organization that limits no app.",
    }),
  })
  .openapi("App");

export type AppView = z.infer<typeof appSchema>;

export const listAppsRoute = v2Route({
  method: "get",
  path: "/apps",
  auth: "user",
  authOptions: { requireWorkspace: false },
  summary: "List the apps that can be connected",
  description:
    "Every app, by name. The list is short and fixed, so it comes in one page: nextCursor is always null. With ?vault=, each app says whether the organization lets that vault connect it.",
  request: {
    query: z.object({
      vault: z.string().min(1).max(200).optional().openapi({
        description: "A vault you can use. Each app's available is for it.",
      }),
    }),
  },
  responses: {
    200: {
      description: "Every app.",
      content: { "application/json": { schema: pageSchema(appSchema) } },
    },
    404: errorJson("No such vault for you in this organization."),
  },
});

/**
 * Whether a sign-in with this app can start. An app that takes a pasted key
 * needs nothing first. An OAuth app needs an OAuth app to sign in with: the
 * server's own (its settings are all present), or the organization's.
 */
const setupOf = (
  app: AppDefinition,
  organizationHas: ReadonlySet<string>,
): AppView["setup"] => {
  if (app.connectionMethod.type !== "oauth" || !app.configurable)
    return "ready";
  if (resolveEnvAppCredentials(app) !== null) return "ready";
  return organizationHas.has(app.id) ? "ready" : "needs_setup";
};

export const toAppView = (
  app: AppDefinition,
  organizationHas: ReadonlySet<string>,
  /** The apps the vault may connect. null: every app. */
  allowed: ReadonlySet<string> | null = null,
): AppView => ({
  id: app.id,
  name: app.name,
  description: app.description,
  icon: app.icon,
  darkIcon: app.darkIcon ?? null,
  connection: app.connectionMethod.type,
  database: app.database !== undefined,
  setup: setupOf(app, organizationHas),
  available: allowed === null || allowed.has(app.id),
});

/**
 * The apps a vault may connect, from the organization's availability
 * setting. null: every app (no setting in this build, or an organization
 * that limits none). The vault is checked first: one the caller cannot use
 * reads as missing, so the answer never says that a vault exists.
 */
const allowedFor = async (
  auth: Parameters<typeof assertVaultAccess>[0],
  vaultId: string | undefined,
): Promise<ReadonlySet<string> | null> => {
  if (vaultId === undefined) return null;
  try {
    await assertVaultAccess(auth, vaultId);
  } catch (error) {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw new ServiceError("NOT_FOUND", "Vault not found.");
    throw error;
  }
  const providers = await vaultAppFilter()?.getAvailableProviders(
    vaultId,
    auth.organizationId,
  );
  return providers == null ? null : new Set(providers);
};

/** Mounts `/apps` on the `/v2` app. */
export const registerAppRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listAppsRoute, async (c) => {
    const auth = c.get("auth");
    const { vault } = c.req.valid("query");
    // The organization's own OAuth apps, by the caller's organization only.
    // A group's app (one Google app for every Google product) comes back
    // already spread over its members.
    const [allowed, configured] = await Promise.all([
      allowedFor(auth, vault),
      getOrgAppConfig()?.listEnabledConfigs(auth.organizationId),
    ]);
    const organizationHas = new Set(Object.keys(configured ?? {}));
    const data = getApps()
      .map((definition) => toAppView(definition, organizationHas, allowed))
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    return c.json({ data, nextCursor: null }, 200);
  });
};
