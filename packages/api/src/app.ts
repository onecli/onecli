import { Hono } from "hono";
import type {
  SessionProvider,
  OrgAppConfigProvider,
  AccessCheck,
  PolicyValidator,
  RuleActionGate,
} from "./providers";
import type { ApiEnv } from "./types";
import {
  initSession,
  initOrgAppConfig,
  initSelfUrl,
  initPolicyValidator,
  initRuleActionGate,
} from "./providers";
import { initAccessCheck } from "./providers/access-check";
import { ensureEditionDefaults } from "./edition-defaults";
import type { ApiHooks } from "./hooks";
import { installLegacyProjectCompat } from "./lib/legacy-project-compat";
import { errorHandler, notFoundHandler } from "./middleware/error-handler";
import { mountV2 } from "./lib/openapi/mount";
import { API_V1_PREFIX, API_V2_PREFIX } from "./lib/api-surface";
import { failureAudit } from "./middleware/failure-audit";
import {
  agentDiscoveryRoutes,
  authDiscoveryHeaders,
} from "./routes/agent-discovery";
import { healthRoutes } from "./routes/health";
import { instanceRoutes } from "./routes/instance";
import { agentRoutes } from "./routes/agents";
import { agentImageRoutes } from "./routes/agent-images";
import { secretRoutes } from "./routes/secrets";
import {
  policyReflectRoutes,
  agentReflectRoutes,
  connectionReflectRoutes,
  orgPolicyReflectRoutes,
} from "./routes/policy-reflect";
import { unsubscribeRoutes } from "./routes/unsubscribe";
import { agentGrantsRoutes, connectionGrantsRoutes } from "./routes/grants";
import {
  removedAgentEquipmentRoutes,
  removedAgentGroupsLookupRoutes,
  removedConnectionAgentRoutes,
  removedContainerConfigRoutes,
  removedOrgAgentGroupRoutes,
  removedOrgAgentRoutes,
  removedOrgRuleRoutes,
  removedOrgSettingsRoutes,
  removedWorkspacePolicyRoutes,
  removedRuleRoutes,
} from "./routes/removed-routes";
import { userRoutes } from "./routes/user";
import { appRoutes } from "./routes/apps";
import { connectionRoutes } from "./routes/connections";
import { vaultRoutes } from "./routes/vaults";
import { gatewayUrlRoutes, gatewayCaRoutes } from "./routes/gateway";
import { countsRoutes } from "./routes/counts";
import { skillRoutes } from "./routes/skill";
import { credentialStubRoutes } from "./routes/credential-stubs";
import { migrateNanoclawRoutes } from "./routes/migrate-nanoclaw";
import { orgRoutes } from "./routes/org";
import { internalRoutes } from "./routes/internal";
import {
  authSessionRoutes,
  initSessionHooks,
  type SessionHooks,
} from "./routes/auth-session";
import { cliAuthRoutes } from "./routes/cli-auth";
import { installRoutes } from "./routes/install";
import { onboardingRoutes } from "./routes/onboarding";
import { faviconRoutes } from "./routes/favicon";
import { workspaceRoutes } from "./routes/workspaces";
import { orgPolicyRoutes } from "./routes/org-policy";
import { alwaysAllowRoutes } from "./routes/always-allow";
import { orgSecretRoutes } from "./routes/org-secrets";
import { orgConnectionRoutes } from "./routes/org-connections";
import { orgAppRoutes, orgAppRoutesLegacy } from "./routes/org-apps";
import { initSessionFreshness } from "./providers/session-freshness";
import type { SessionFreshness } from "./providers/session-freshness";

/**
 * Host-level overrides of the edition defaults. Every provider seam resolves
 * its own implementation from the build's answers. These options
 * exist only where a host genuinely varies (selfUrl, sessionHooks, version) or
 * where tests need an injection point (the rest).
 */
export interface CreateApiAppOptions {
  /** Override of the edition default (cloud: org-level app-config reads). */
  orgAppConfig?: OrgAppConfigProvider;
  /**
   * This host's own public URL (OAuth callbacks, redirects). Defaults to
   * APP_URL — the api-server passes its API origin instead.
   */
  selfUrl?: string;
  /** Override of the access check (`providers/access-check.ts`), for tests. */
  accessCheck?: AccessCheck;
  /** Override of the edition default (cloud: plan and shape check;
   * onprem: the shared validator). */
  policyValidator?: PolicyValidator;
  /** Override of the edition default (hosted: tier-limited rule actions;
   * onprem: group rules need the build's access check). */
  ruleActionGate?: RuleActionGate;
  sessionHooks?: Partial<SessionHooks>;
  /**
   * Where "confirm it's you" is read and recorded for this host's sign-in.
   * No value: nothing counts as recent, so keys cannot be made.
   */
  sessionFreshness?: SessionFreshness;
  version?: string;
  /**
   * What this build adds to the shared API, routes included (`hooks.routes`,
   * mounted after the shared ones). Tests pass a single router there.
   */
  hooks?: ApiHooks;
}

export const createApiApp = (
  session: SessionProvider,
  options?: CreateApiAppOptions,
) => {
  ensureEditionDefaults(options?.hooks);
  initSession(session);
  if (options?.orgAppConfig) initOrgAppConfig(options.orgAppConfig);
  if (options?.selfUrl) initSelfUrl(options.selfUrl);
  if (options?.accessCheck) initAccessCheck(options.accessCheck);
  if (options?.policyValidator) initPolicyValidator(options.policyValidator);
  if (options?.ruleActionGate) initRuleActionGate(options.ruleActionGate);
  if (options?.sessionHooks) initSessionHooks(options.sessionHooks);
  if (options?.sessionFreshness) {
    initSessionFreshness(options.sessionFreshness);
  }

  // One router, two surfaces (`API_SURFACE_PREFIXES`). `/v1` is the clone
  // below, unchanged. `/v2` is mounted on the root and shares the router, so
  // this app's fetch serves both.
  const root = new Hono<ApiEnv>();
  // Before every route, so it sees the finished response of both surfaces.
  root.use(`${API_V1_PREFIX}/*`, failureAudit);
  root.use(`${API_V2_PREFIX}/*`, failureAudit);
  // Every 401 of both surfaces says where an agent gets a credential.
  root.use(`${API_V1_PREFIX}/*`, authDiscoveryHeaders);
  root.use(`${API_V2_PREFIX}/*`, authDiscoveryHeaders);
  // `auth.md` and its RFC 9728 metadata, on the root beside both surfaces.
  root.route("/", agentDiscoveryRoutes());
  const app = root.basePath(API_V1_PREFIX);
  app.onError(errorHandler);
  app.notFound(notFoundHandler);

  // Rename compat (TEMPORARY, see the file's deletion recipe): bridges the
  // legacy X-Project-Id/?_project scope inputs and aliases /v1/projects*.
  // Before every route mount, so the middleware precedes all handlers.
  installLegacyProjectCompat(app);

  app.route("/health", healthRoutes(options?.version));
  app.route("/instance", instanceRoutes(options?.version));
  app.route("/auth/session", authSessionRoutes());
  app.route("/auth/cli", cliAuthRoutes());
  app.route("/agents", agentRoutes());
  // The PUBLIC avatar read: sessionless on purpose (an `<img>` carries no
  // bearer token); the fence is the unguessable imageKey in the path.
  app.route("/agent-images", agentImageRoutes());
  app.route("/secrets", secretRoutes());
  app.route("/user", userRoutes());
  app.route("/apps", appRoutes());
  app.route("/connections", connectionRoutes());
  // Read-only policy reflections (step 9.7b) compose onto the same base paths.
  // Since step 10 they are SHARED: onprem shows effective access on the
  // agent's Connections section too, and each route redacts org-rule details
  // unless the access check says the caller may read them.
  app.route("/policy", policyReflectRoutes());
  // A card's "Always allow" (approve + allow that tool in the agent's grant).
  // Auth is per route, like the reflections above: a blanket middleware on
  // this base would 401 the anonymous `/policy` 410 tombstones mounted below.
  app.route("/policy", alwaysAllowRoutes());
  app.route("/agents", agentReflectRoutes());
  app.route("/connections", connectionReflectRoutes());
  // The org-scoped reflection is FREE like the rest (decided 2026-08-17):
  // org-scope rules bind every deployment (only their group arms need the
  // private features), so the admins they bind can see them. Admin-only via
  // auth.
  app.route("/org/policy", orgPolicyReflectRoutes());
  // One-click unsubscribe (RFC 8058) — free shared behavior: any deployment
  // that sends email links here. Token-only; sessionless by nature.
  app.route("/webhooks/unsubscribe", unsubscribeRoutes());
  // The attach-model grants surface (step 2): agent⇄credential grants compiled
  // into source:"grant" policy rules, composed onto the same base paths.
  app.route("/agents", agentGrantsRoutes());
  app.route("/connections", connectionGrantsRoutes());
  app.route("/vaults", vaultRoutes());
  app.route("/gateway-url", gatewayUrlRoutes());
  app.route("/gateway", gatewayCaRoutes());
  app.route("/counts", countsRoutes());
  app.route("/skill", skillRoutes());
  app.route("/credential-stubs", credentialStubRoutes());
  app.route("/migrate", migrateNanoclawRoutes());
  app.route("/install", installRoutes());
  app.route("/onboarding", onboardingRoutes());
  app.route("/favicon", faviconRoutes());
  // Workspace CRUD; the org-scoped access surface composes onto this same
  // base path from the build's extra routes, when it has them.
  app.route("/workspaces", workspaceRoutes());
  // The current-org read (bare /v1/org). Its middleware is per-handler, never
  // `use("*")`, so it cannot shadow the /org/<segment> routers around it.
  app.route("/org", orgRoutes());
  // Org policy CRUD. Shares the base path with `orgPolicyReflectRoutes`
  // (mounted with the other reflections above) — the two define disjoint
  // sub-paths, and both apply the same org-admin auth.
  app.route("/org/policy", orgPolicyRoutes());
  // Org credentials (secrets, connections, apps): free on every edition —
  // one org-level connection/secret serves every workspace. Admin-gated
  // writes like the other free /org routers.
  app.route("/org/secrets", orgSecretRoutes());
  app.route("/org/connections", orgConnectionRoutes());
  app.route("/org/apps", orgAppRoutes());
  // Wire-compat forwards for deployed CLIs (/org/app-config/* → /org/apps/*).
  orgAppRoutesLegacy(app);
  app.route("/internal", internalRoutes());
  // 410 Gone for the old-model paths step 10 removed. LAST, so every live route
  // above wins the first-match — these only catch what no longer exists.
  app.route("/rules", removedRuleRoutes());
  app.route("/agents", removedAgentEquipmentRoutes());
  app.route("/connections", removedConnectionAgentRoutes());
  // Workspace-scope policy CRUD retired in attach-model step 6. Mounted on the
  // same base path as `policyReflectRoutes` above, which is why the shim
  // enumerates exact sub-paths instead of a wildcard: the reflections
  // (`/v1/policy/effective-app-permissions`) must keep answering.
  app.route("/policy", removedWorkspacePolicyRoutes());
  // 410 Gone — the agent-groups directory surface (feature removed 2026-07).
  // The `/agents` lookup shim mounts after every live `/agents` router above.
  app.route("/org/agent-groups", removedOrgAgentGroupRoutes());
  app.route("/org/agents", removedOrgAgentRoutes());
  app.route("/agents", removedAgentGroupsLookupRoutes());
  // 410 Gone for the org-scope twins of the removed paths (see
  // routes/removed-routes.ts). In the shared app, so every build answers 410.
  // No live /org router shares these two prefixes.
  app.route("/org/rules", removedOrgRuleRoutes());
  app.route("/org/settings", removedOrgSettingsRoutes());
  // 410 Gone for the call that handed out an old agent token (3.0).
  app.route("/container-config", removedContainerConfigRoutes());

  options?.hooks?.routes?.(app);

  mountV2(root, {
    version: options?.version,
    routes: options?.hooks?.v2Routes,
  });

  return app;
};
