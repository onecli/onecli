import { SECRET_ENCRYPTION_KEY } from "./lib/env";
import {
  buildCapability,
  installBuildCapabilities,
} from "./lib/build-capabilities";
import type { ApiHooks } from "./hooks";
import { cryptoService as localCrypto } from "./lib/crypto";
import { assertWriteFormat } from "./lib/ciphertext-write-format";
import * as oauthOrg from "./apps/oauth-org";
import { orgAppConfig } from "./apps/org-app-config";
import { onpremNewWorkspacePolicySeeder } from "./services/policy-onprem-seeder";
import { initEmailVouch } from "./lib/identity-conflict";
import { initCallerAddress } from "./lib/client-address";
import { initPolicyShapeCheck } from "./services/policy-onprem-validator";
import { markBuildFeaturesOn } from "./lib/build-features";
import { setDefaultCrypto } from "./providers/crypto";
import { initOAuthOrg, setDefaultOAuthOrg } from "./providers/oauth-org";
import { setDefaultReachableApps } from "./providers/reachable-apps";
import { setDefaultSessionEnforcer } from "./providers/session-enforcer";
import { setDefaultSessionThrottle } from "./providers/session-throttle";
import { setDefaultSignupThrottle } from "./providers/signup-throttle";
import { setDefaultAuthKeyFailureLimit } from "./providers/auth-key-failure-limit";
import {
  initOrgAppConfig,
  setDefaultOrgAppConfig,
} from "./providers/org-app-config";
import {
  initAccessCheck,
  setDefaultAccessCheck,
} from "./providers/access-check";
import { setDefaultConnectionHooks } from "./providers/hooks/connection-hooks";
import { setDefaultResourceHooks } from "./providers/hooks/resource-hooks";
import {
  setDefaultTeamHooks,
  initTeamHooks,
} from "./providers/hooks/team-hooks";
import {
  setDefaultOrganizationHooks,
  initOrganizationHooks,
} from "./providers/hooks/organization-hooks";
import { setDefaultRuleActionGate } from "./providers/hooks/rule-action-gate";
import { setDefaultPolicyValidator } from "./providers/hooks/policy-validator";
import { setDefaultNewOrgPolicySeeder } from "./providers/hooks/new-org-policy-seeder";
import { initServiceLinkHooks } from "./providers/hooks/service-link-hooks";
import { initRewrapHooks } from "./providers/hooks/rewrap-hooks";
import { initAccessLimits } from "./providers/hooks/access-limits";
import { initUsageExtraCounts } from "./providers/hooks/usage-extra-counts";
import { initSharedVaultCount } from "./providers/hooks/shared-vault-count";
import { initAuditRetentionHooks } from "./providers/hooks/audit-retention";
import { initProductEvents } from "./providers/hooks/product-events";
import { initAuditNames } from "./services/audit-service";
import { markEditionDefaultsApplied } from "./providers/edition-state";

let applied = false;

/**
 * The envelope backend this process would use for stored secrets, if any.
 * Only a build whose answers allow one takes it; every other uses local AES.
 * Read from the hooks passed, so the start check gives the same answer before
 * `ensureEditionDefaults` has installed them.
 */
const envelopeFor = (hooks: ApiHooks): ApiHooks["envelopeCrypto"] =>
  (hooks.capabilities?.envelopeSecretsAllowed ??
  buildCapability("envelopeSecretsAllowed"))
    ? hooks.envelopeCrypto
    : undefined;

/**
 * The start check of the envelope backend this process would seal with, if
 * it has one (its key settings). Nothing to check with a local key: then
 * the envelope backend is never used.
 */
const assertEnvelopeReady = (hooks: ApiHooks): void => {
  if (SECRET_ENCRYPTION_KEY) return;
  envelopeFor(hooks)?.assertReady?.();
};

/**
 * Refuse to run a server that cannot read stored secrets: no
 * SECRET_ENCRYPTION_KEY, and no envelope backend to use instead. The gateway
 * refuses to start on the same condition. A host calls this once at startup,
 * so the failure is one clear line before anything connects, not an error on
 * the first secret.
 *
 * A set but malformed key is not judged here: it selects local AES, which
 * rejects it with the exact reason.
 */
export const assertSecretCrypto = (hooks: ApiHooks = {}): void => {
  // A bad write format setting is refused here too, by name.
  assertWriteFormat();
  // A bad old keys setting is refused by place, never by value. Set with
  // no current key, it is refused too (an envelope backend has its own
  // key map and never reads it).
  localCrypto.assertReady?.();
  if (SECRET_ENCRYPTION_KEY) return;
  if (envelopeFor(hooks)) {
    // The backend's own start check: a bad key setting is refused by name.
    assertEnvelopeReady(hooks);
    return;
  }
  throw new Error(
    "SECRET_ENCRYPTION_KEY is not set, and this API has no other way to " +
      "encrypt stored secrets. Set it to the same value the gateway uses: " +
      "the API encrypts secrets with that key and the gateway decrypts " +
      "them, so the two must match. Generate one with: " +
      `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
  );
};

/**
 * Which backend this process seals and opens stored secrets with, by the
 * rule `ensureEditionDefaults` installs it by: a local key when
 * SECRET_ENCRYPTION_KEY is set or the build has no envelope backend, else
 * the envelope backend. Each opens only its own format from before v2.
 */
export const storedSecretBackend = (
  hooks: ApiHooks = {},
): "local" | "envelope" =>
  SECRET_ENCRYPTION_KEY || !envelopeFor(hooks) ? "local" : "envelope";

/**
 * Install `value` as a slot's cloud default when the build passes it. A slot
 * left empty keeps failing loudly when read on the cloud edition
 * (`providers/edition-state.ts`), so a build without the hook never runs the
 * hosted edition on self-host behaviour by accident.
 */
const installIfGiven = <T>(
  value: T | undefined,
  install: (v: T) => void,
): void => {
  if (value !== undefined) install(value);
};

/**
 * Inject the running edition's provider defaults, once per process.
 *
 * The provider getters themselves stay CLIENT-SAFE: several cloud
 * implementations (KMS crypto, session checks, role checks, the plan graph
 * with its Redis client, the policy seeders with the DB client) must never
 * enter a browser bundle, and provider getters ride service graphs that
 * client files import. So the cloud implementations live here (a module
 * exported from the package ROOT only, imported exclusively by server entry
 * points) and are injected imperatively. STILL required on every server boot
 * path:
 *
 * - `createApiApp`: every HTTP host (the api-server, and any host a build
 *   adds).
 * - the web app's server start (`instrumentation.ts` and
 *   `lib/init/server.ts`): its server components and route guards call the
 *   shared services directly, without ever running `createApiApp`.
 * - standalone server scripts that touch providers.
 *
 * `hooks` is what the build adds (see `hooks.ts`). The first call wins, so
 * every host passes the same hooks on each of its boot paths. A build without
 * a hook keeps the shared default; on the cloud edition a slot with no shared
 * default then fails loudly when read.
 *
 * A cloud read of an uninjected default FAILS LOUDLY (see
 * `providers/edition-state.ts`) — silently falling through to the onprem
 * default would mean a build's limits, role checks, sign-in or key service
 * quietly off on the hosted platform. Idempotent: guarded to run once per
 * process.
 */
export const ensureEditionDefaults = (hooks: ApiHooks = {}): void => {
  // Every server start path runs this (the API app, the dashboard's server,
  // standalone scripts), so a bad write format setting stops each of them at
  // start, before `applied` is set: a caller that catches and retries is
  // refused again. The envelope backend's key settings are checked the same
  // way.
  assertWriteFormat();
  assertEnvelopeReady(hooks);
  if (applied) return;
  applied = true;

  // What this build does, per behaviour: first, so every slot below and
  // every shared reader after this sees the build's answers.
  if (hooks.capabilities) installBuildCapabilities(hooks.capabilities);
  const slotsTakeBuildDefaults = buildCapability("slotsTakeBuildDefaults");

  // Org-scoped OAuth interception and the org app-config tier are shared
  // features (both editions serve /org/apps + /org/connections), but their
  // implementations ride the DB client and the connection services, too
  // heavy for the client-reachable providers barrel. So they are injected
  // here on every server boot: the cloud arm through the slot's cloud
  // default, the onprem arm through the override (`init*`: a slot's cloud
  // default is invisible to the onprem getter).
  if (slotsTakeBuildDefaults) {
    setDefaultOAuthOrg(oauthOrg);
    setDefaultOrgAppConfig(orgAppConfig);
  } else {
    initOAuthOrg(oauthOrg);
    initOrgAppConfig(orgAppConfig);
  }

  // Two free calls take an optional answer from the build on every edition:
  // the extra proof of a session's email, and the shape check of a policy's
  // resource limits. Without them: no extra proof, and limits are refused.
  initEmailVouch(hooks.emailVouch ?? null);
  initCallerAddress(hooks.callerAddress ?? null);
  initPolicyShapeCheck(hooks.policyShapeCheck ?? null);
  // Which organization services a vault may use: the same on every edition,
  // and nothing without the build's answer.
  initServiceLinkHooks(hooks.serviceLinks ?? null);
  // And the re-encrypt pass, for the cells only this build has.
  initRewrapHooks(hooks.rewrap ?? null);
  // More usage counts, the same on every edition: none unless the build
  // passes some.
  initUsageExtraCounts(hooks.usageExtraCounts ?? null);
  initAccessLimits(hooks.accessLimits ?? null);
  // Shared vaults for the Overview: none unless the build counts them.
  initSharedVaultCount(hooks.sharedVaultCount ?? null);
  // Audit retention follows the plan, and only the hosted edition has
  // plans: installed in its arm below. A self-host keeps the default.
  initAuditRetentionHooks(null);
  // The audit names this build writes, on top of the shared ones. The same
  // on every edition: rows read back as stored either way.
  initAuditNames(hooks.auditNames ?? null);
  // What people did on the way to a working vault: recorded nowhere unless
  // the build takes it. The build decides where it does.
  initProductEvents(hooks.productEvents ?? null);

  if (slotsTakeBuildDefaults) {
    // Secret crypto follows config presence, by the same rule as the gateway's
    // `wiring::create_crypto_service`: an explicit SECRET_ENCRYPTION_KEY
    // selects local AES, otherwise the build's envelope backend. The two MUST
    // agree: the gateway decrypts only the format its own backend writes, so
    // a row this side encrypts with the other backend is unreadable at
    // injection time. With neither, local AES stays in the slot and refuses
    // every call by naming the key (`assertSecretCrypto` refuses the same
    // deployment at startup).
    setDefaultCrypto(
      SECRET_ENCRYPTION_KEY ? localCrypto : (envelopeFor(hooks) ?? localCrypto),
    );
    installIfGiven(hooks.appFilter, setDefaultReachableApps);
    installIfGiven(hooks.sessionCheck, setDefaultSessionEnforcer);
    installIfGiven(hooks.sessionThrottle, setDefaultSessionThrottle);
    installIfGiven(hooks.signupThrottle, setDefaultSignupThrottle);
    installIfGiven(hooks.authKeyFailureLimit, setDefaultAuthKeyFailureLimit);
    installIfGiven(hooks.accessCheck, setDefaultAccessCheck);
    installIfGiven(hooks.connectionHooks, setDefaultConnectionHooks);
    installIfGiven(hooks.resourceHooks, setDefaultResourceHooks);
    installIfGiven(hooks.teamHooks, setDefaultTeamHooks);
    installIfGiven(hooks.organizationHooks, setDefaultOrganizationHooks);
    installIfGiven(hooks.ruleActionGate, setDefaultRuleActionGate);
    installIfGiven(hooks.policyCheck, setDefaultPolicyValidator);
    installIfGiven(hooks.newOrgPolicySeeder, setDefaultNewOrgPolicySeeder);
    initAuditRetentionHooks(hooks.auditRetention ?? null);
  } else {
    // The seeder is the one provider whose ONPREM arm is also too heavy for
    // the client graph (it rides policy-service → the DB client).
    setDefaultNewOrgPolicySeeder(onpremNewWorkspacePolicySeeder);

    // A build that has organization hooks installs them on every self-host.
    // Without them the shared service caps at one owned organization.
    if (hooks.organizationHooks) initOrganizationHooks(hooks.organizationHooks);

    // A build that passes an access check installs it, and every
    // shared caller then asks it. `init*`, not `setDefault*`: the cloud
    // default arm of a slot is invisible to the self-host getter. The flag
    // is set last, after the check is in place, so a reader never sees the
    // build's features on with nothing to answer them. A build without one
    // keeps the default: a person is the owner of their own organization.
    if (hooks.accessCheck) {
      initAccessCheck(hooks.accessCheck);
      // The team hooks reconcile invited roles against group mappings. Their
      // seat-cap half is inert here (no plans on this edition).
      if (hooks.teamHooks) initTeamHooks(hooks.teamHooks);
      markBuildFeaturesOn();
    }
  }

  markEditionDefaultsApplied();
};
