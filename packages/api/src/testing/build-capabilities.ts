import {
  installBuildCapabilities,
  PUBLIC_CAPABILITIES,
  type BuildCapabilities,
} from "../lib/build-capabilities";

/**
 * The answers of a build that runs the strict, all-features behaviour (the
 * one with private code, on the hosted setting), for shared tests that pin
 * that arm without loading private code. `false`: the public build's.
 */
export const testCapabilities = (strict: boolean): BuildCapabilities =>
  strict
    ? {
        ...PUBLIC_CAPABILITIES,
        slotsTakeBuildDefaults: true,
        envelopeSecretsAllowed: true,
        localSignIn: false,
        strictOAuthStateSecret: true,
        defaultWorkspaceFallback: false,
        pinnedSelfOrigin: true,
        pinnedDashboardOrigin: true,
        caFromHomeDir: false,
        platformAppNeedsUserAuth: true,
        allFeaturesOn: true,
        conflictLogAtInfo: true,
        rejectionsPointToCloud: false,
        paidPlans: true,
        agentApiSkipsGateway: false,
        reportedEdition: "cloud",
      }
    : { ...PUBLIC_CAPABILITIES };

/** Install `testCapabilities(strict)` for this process. */
export const installTestCapabilities = (strict: boolean): void =>
  installBuildCapabilities(testCapabilities(strict));
