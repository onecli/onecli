import type { SharedVaultCount } from "./providers/hooks/shared-vault-count";
import type { Hono } from "hono";
import type { CallerAddress } from "./lib/client-address";
import type { CryptoService } from "./lib/crypto-types";
import type { ApiEnv } from "./types";
import type { AccessCheck } from "./providers/access-check";
import type {
  AppFilter,
  SessionEnforcer,
  SessionThrottle,
  SessionUser,
  SignupThrottle,
  AuthKeyFailureLimit,
} from "./providers/types";
import type { ConnectionHooks } from "./providers/hooks/connection-hooks";
import type { ResourceHooks } from "./providers/hooks/resource-hooks";
import type { TeamHooks } from "./providers/hooks/team-hooks";
import type { OrganizationHooks } from "./providers/hooks/organization-hooks";
import type { RuleActionGate } from "./providers/hooks/rule-action-gate";
import type { PolicyValidator } from "./providers/hooks/policy-validator";
import type { NewOrgPolicySeeder } from "./providers/hooks/new-org-policy-seeder";
import type { ServiceLinkHooks } from "./providers/hooks/service-link-hooks";
import type { RewrapHooks } from "./providers/hooks/rewrap-hooks";
import type { AccessLimits } from "./providers/hooks/access-limits";
import type { UsageExtraCounts } from "./providers/hooks/usage-extra-counts";
import type { AuditRetentionHooks } from "./providers/hooks/audit-retention";
import type { ProductEvents } from "./providers/hooks/product-events";
import type { BuildV2Routes } from "./lib/openapi/build-routes";
import type { BuildCapabilities } from "./lib/build-capabilities";
import type { AuditNames } from "./services/audit-service";

/**
 * Whether a session proves it owns its email, beyond what the session itself
 * says (a verified claim, a Google sign-in). Used when a sign-in meets an
 * existing account with the same email. No hook: no extra proof.
 */
export type EmailVouch = (session: SessionUser) => Promise<boolean>;

/**
 * Checks the resource limits a policy sets against what the connection can
 * reach. Throws a `ServiceError` to refuse. Used by the self-host policy
 * check. No hook: resource limits are refused.
 */
export type PolicyShapeCheck = (
  provider: string,
  metadata: Record<string, unknown> | null,
  policy: Record<string, unknown>,
) => Promise<void>;

/**
 * What a build adds to the shared API. The host that starts the process
 * passes it in (`createApiApp` options, `ensureEditionDefaults`). The default
 * adds nothing: each field left out keeps the shared behaviour, and on the
 * cloud edition a provider with no shared default fails loudly when read.
 */
export interface ApiHooks {
  /**
   * An envelope backend for stored secrets, used on the cloud edition when
   * SECRET_ENCRYPTION_KEY is not set.
   */
  envelopeCrypto?: CryptoService;
  /** Routes mounted after the shared ones. No hook: no extra routes. */
  routes?: (app: Hono<ApiEnv>) => void;
  /**
   * `/v2` routes mounted after the shared ones. No hook: none. Each must be
   * made with `v2Route()` and may not take a path a shared route answers
   * (`lib/openapi/build-routes.ts` refuses to start otherwise).
   */
  v2Routes?: BuildV2Routes;
  /** Which apps a workspace may connect. No hook: every app. */
  appFilter?: AppFilter;
  /** A check on every signed-in session. No hook: every session passes. */
  sessionCheck?: SessionEnforcer;
  /** A throttle on `/auth/session`. No hook: no throttle. */
  sessionThrottle?: SessionThrottle;
  /**
   * A throttle on the `/v2/signups` calls that need no sign-in. No hook:
   * none (the sign-up's own limit per address still counts).
   */
  signupThrottle?: SignupThrottle;
  /**
   * A limit on failed auth key tries, per address. No hook: none.
   */
  authKeyFailureLimit?: AuthKeyFailureLimit;
  /**
   * The access check: a person's standing in an organization, and whether
   * they may use a vault. No hook: a person is the owner of their own
   * organization (`providers/access-check.ts`).
   */
  accessCheck?: AccessCheck;
  /** Runs before a connection is made. No hook: nothing to check. */
  connectionHooks?: ConnectionHooks;
  /** Runs before an agent session starts, or a secret or vault is made. */
  resourceHooks?: ResourceHooks;
  /** Runs when people join, change role or leave an organization. */
  teamHooks?: TeamHooks;
  /** Runs before an organization is made or deleted. */
  organizationHooks?: OrganizationHooks;
  /** Which rule actions an organization may use. */
  ruleActionGate?: RuleActionGate;
  /** Checks a policy before it is stored, on the cloud edition. */
  policyCheck?: PolicyValidator;
  /** Writes the policy a new organization starts with, on the cloud edition. */
  newOrgPolicySeeder?: NewOrgPolicySeeder;
  /** Whether a session proves its email beyond its own claims. */
  emailVouch?: EmailVouch;
  /**
   * How this build reads a caller's address in front of its network, for
   * throttles. No hook: the connection's address, and a listed proxy's
   * forwarded-for.
   */
  callerAddress?: CallerAddress;
  /** Checks the resource limits of a policy on a self-hosted install. */
  policyShapeCheck?: PolicyShapeCheck;
  /**
   * Which organization services a vault may use, and what runs when a vault is
   * made. No hook: no service is shared with any vault, and nothing runs.
   */
  serviceLinks?: Partial<ServiceLinkHooks>;
  /** Encrypted cells of this build's own tables, for the re-encrypt pass. */
  rewrap?: RewrapHooks;
  /** More counts for the usage answer. No hook: none. */
  usageExtraCounts?: UsageExtraCounts;
  /** No hook: refuse a limit on write, permit clearing, reflect none. */
  accessLimits?: AccessLimits;
  /**
   * What this build does, per behaviour (`lib/build-capabilities.ts`).
   * Installed first, before any slot. No hook: the public build's answers.
   */
  capabilities?: BuildCapabilities;
  /** How many vaults more than one person may use. No hook: none. */
  sharedVaultCount?: SharedVaultCount;
  /**
   * How many days of audit log an organization reads, on the hosted
   * edition. No hook, or a self-host: one day.
   */
  auditRetention?: AuditRetentionHooks;
  /**
   * The audit resource and source names this build writes, added to the
   * shared ones. No hook: only the shared names.
   */
  auditNames?: AuditNames;
  /**
   * Told when a vault is made, and when a service is connected or could not
   * be. No hook: nothing is recorded.
   */
  productEvents?: ProductEvents;
}
