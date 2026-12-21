/**
 * What this build does, named per behaviour. Shared code asks these and never
 * which build it is: the build that starts the process decides, and installs
 * its answers through `ensureEditionDefaults(hooks)` (`hooks.capabilities`).
 *
 * Three answers per capability:
 *
 * - installed: what the build passed. Always wins.
 * - `PUBLIC_CAPABILITIES`: the public build's answers, right whenever the
 *   private code is absent. A process with no private code reads these.
 * - `STRICT_CAPABILITIES`: read when the private code is loaded
 *   (`notePrivateBuild`) but nothing was installed yet. A start path that
 *   forgot to install then takes the safer answer (a required secret, a
 *   pinned origin, no second sign-in), never the open one.
 *
 * Dependency-free on purpose (beyond the dependency-free build features
 * flag): client-reachable modules read it.
 *
 * The state lives on `globalThis`, per process, like the provider slots in
 * `providers/edition-state.ts`: Next.js dev loads each route graph in its own
 * module registry, and one install must reach all of them. Tests keep a
 * module-scoped store instead (see `testStore`); a test that needs the
 * build's answers installs them (`testing/build-capabilities.ts`) or calls
 * `ensureEditionDefaults` with the build's hooks.
 */

import { buildFeaturesOn } from "./build-features";

export interface BuildCapabilities {
  /** Provider slots take the defaults the build injects, and a slot read
   * before they are injected fails loudly. Off: each slot's own default. */
  slotsTakeBuildDefaults: boolean;
  /** Stored secrets may be sealed with the build's envelope backend, when
   * no SECRET_ENCRYPTION_KEY is set. Off: a local key only. */
  envelopeSecretsAllowed: boolean;
  /** This API runs the email and password sign-in (better-auth), and may
   * adopt an install from before it. Off: sign-in is the build's own. */
  localSignIn: boolean;
  /** OAuth state is signed with OAUTH_STATE_SECRET only, never a fallback. */
  strictOAuthStateSecret: boolean;
  /** A request that names neither a workspace nor an organization falls
   * back to the person's default workspace. */
  defaultWorkspaceFallback: boolean;
  /** Origins for redirects come from this server's own pinned URL, never
   * from request headers or other settings. */
  pinnedSelfOrigin: boolean;
  /** Browsers may call this API from the dashboard's own origin only. */
  pinnedDashboardOrigin: boolean;
  /** The gateway CA may be read from its default file on this machine. */
  caFromHomeDir: boolean;
  /** The platform's GitHub app is used only with the person's own auth. */
  platformAppNeedsUserAuth: boolean;
  /** Every feature beside the shared API is on (`/v1/instance` entitled).
   * Also on, whatever this says, once the build installed its access
   * checker (`lib/build-features.ts`). */
  allFeaturesOn: boolean;
  /** The agent conflict line is kept at info, whatever the root level. */
  conflictLogAtInfo: boolean;
  /** A refusal of a feature this build lacks says where to find it. */
  rejectionsPointToCloud: boolean;
  /** People pay for plans here: the dashboard shows plan usage, limits and
   * what to pay. Off: no plans, nothing to buy. */
  paidPlans: boolean;
  /** An agent's own calls to this api skip the gateway: NO_PROXY names the
   * api host. Off: only a private, loopback or single-label api host is
   * named. */
  agentApiSkipsGateway: boolean;
  /** The edition name `/v1/instance` reports, kept for the dashboard. */
  reportedEdition: "onprem" | "cloud";
}

export const PUBLIC_CAPABILITIES: Readonly<BuildCapabilities> = Object.freeze({
  slotsTakeBuildDefaults: false,
  envelopeSecretsAllowed: false,
  localSignIn: true,
  strictOAuthStateSecret: false,
  defaultWorkspaceFallback: true,
  pinnedSelfOrigin: false,
  pinnedDashboardOrigin: false,
  caFromHomeDir: true,
  platformAppNeedsUserAuth: false,
  allFeaturesOn: false,
  conflictLogAtInfo: false,
  rejectionsPointToCloud: true,
  paidPlans: false,
  agentApiSkipsGateway: true,
  reportedEdition: "onprem",
});

export const STRICT_CAPABILITIES: Readonly<BuildCapabilities> = Object.freeze({
  ...PUBLIC_CAPABILITIES,
  slotsTakeBuildDefaults: true,
  localSignIn: false,
  strictOAuthStateSecret: true,
  defaultWorkspaceFallback: false,
  pinnedSelfOrigin: true,
  pinnedDashboardOrigin: true,
  caFromHomeDir: false,
  agentApiSkipsGateway: false,
});

export interface CapabilityStore {
  installed: BuildCapabilities | null;
  privateBuild: boolean;
}

const globalForCapabilities = globalThis as unknown as {
  __onecliBuildCapabilities?: CapabilityStore;
};

// Tests keep module-scoped state, as the provider slots do: vitest shares a
// worker's `globalThis` between files, and one file's install must not leak
// into the next.
const testStore: CapabilityStore = { installed: null, privateBuild: false };

const store = (): CapabilityStore =>
  process.env.NODE_ENV === "test"
    ? testStore
    : (globalForCapabilities.__onecliBuildCapabilities ??= {
        installed: null,
        privateBuild: false,
      });

/** Called by `ensureEditionDefaults` with the build's answers. Kept by
 * reference, so an answer may be a getter. */
export const installBuildCapabilities = (caps: BuildCapabilities): void => {
  store().installed = caps;
};

/** Called when the private code loads, before anything is installed. */
export const notePrivateBuild = (): void => {
  store().privateBuild = true;
};

/** Whether a build installed its answers in this process. */
export const buildCapabilitiesInstalled = (): boolean =>
  store().installed !== null;

/** Tests only: forget the install and the private code mark. Returns what
 * was there, for `restoreBuildCapabilities`. */
export const forgetBuildCapabilities = (): CapabilityStore => {
  const s = store();
  const saved = { ...s };
  s.installed = null;
  s.privateBuild = false;
  return saved;
};

/** Tests only: put back what `forgetBuildCapabilities` returned. */
export const restoreBuildCapabilities = (saved: CapabilityStore): void => {
  Object.assign(store(), saved);
};

/** One answer: installed, else strict with private code, else public. */
export const buildCapability = <K extends keyof BuildCapabilities>(
  name: K,
): BuildCapabilities[K] => {
  const s = store();
  const answer = (s.installed ??
    (s.privateBuild ? STRICT_CAPABILITIES : PUBLIC_CAPABILITIES))[name];
  if (name === "allFeaturesOn" && !answer) {
    return buildFeaturesOn() as BuildCapabilities[K];
  }
  return answer;
};

/**
 * What `/v1/instance` tells the browser, and a CLI, this build does, as
 * booleans named for what each does with it. Read from the installed
 * answers, so private code that did not install takes the public ones: no
 * plans, no role screens, the password sign-in.
 */
export interface DashboardCapabilities {
  /** Show plan usage, limits and the screens to pay for a plan. */
  paidPlans: boolean;
  /** Show role screens and enforce roles (the Groups row among them). */
  roleChecks: boolean;
  /** Offer the password sign-in forms (change password among them). */
  passwordSignIn: boolean;
}

export const dashboardCapabilities = (): DashboardCapabilities => {
  const installed = buildCapabilitiesInstalled();
  return {
    paidPlans: installed && buildCapability("paidPlans"),
    roleChecks: installed && buildCapability("allFeaturesOn"),
    passwordSignIn: installed ? buildCapability("localSignIn") : true,
  };
};
