// SERVER-ONLY barrel. The installed implementations (KMS crypto, the session
// enforcer, the access check, org OAuth) are NOT imported here. They are
// injected at boot by `ensureEditionDefaults()`, but the barrel is still server-only:
// the local crypto default reaches node:crypto, and several onprem statics
// ride service graphs. Client code must NEVER import this index.
export {
  type OrgRole,
  type AuthContext,
  KEY_PERMISSIONS,
  keyAllows,
  type KeyPermission,
  type SessionUser,
  type SessionProvider,
  type WorkspaceRef,
  type SessionDenial,
  type SessionEnforcer,
  type SessionThrottle,
  type AgentSessionRequestThrottle,
  type AuthKeyFailureLimit,
  type OAuthOrgHandlers,
  type OrgAppConfigProvider,
  type AppFilter,
  type CryptoService,
  type AppDefinition,
} from "./types";

export { initSession, getSessionProvider } from "./session";
export { initCrypto, getCrypto } from "./crypto";
export { initOAuthOrg, getOAuthOrg } from "./oauth-org";
export { initOrgAppConfig, getOrgAppConfig } from "./org-app-config";
export { getReachableApps, vaultAppFilter } from "./reachable-apps";
export { initStrictApiKeyAuth, getStrictApiKeyAuth } from "./strict-api-keys";
export { initSelfUrl, getSelfUrl } from "./self-url";
// The access check reads the database, so only its type is here. Its calls
// are imported from `./access-check` directly.
export type { AccessCheck } from "./access-check";
export { initSessionEnforcer, getSessionEnforcer } from "./session-enforcer";
export { initSessionThrottle, getSessionThrottle } from "./session-throttle";
export {
  initAgentSessionRequestThrottle,
  getAgentSessionRequestThrottle,
} from "./agent-session-request-throttle";
export {
  initAuthKeyFailureLimit,
  getAuthKeyFailureLimit,
} from "./auth-key-failure-limit";
export {
  type ResourceHooks,
  getResourceHooks,
  initResourceHooks,
  type ConnectionHooks,
  getConnectionHooks,
  type PolicyValidator,
  initPolicyValidator,
  getPolicyValidator,
  type RuleActionGate,
  type RuleWriteScope,
  initRuleActionGate,
  getRuleActionGate,
  type NewOrgPolicySeeder,
  getNewOrgPolicySeeder,
} from "./hooks";
