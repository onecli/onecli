/**
 * Whether this process runs the features a build adds beside the shared API
 * (role checks per workspace, rules that name a group of people). A build
 * turns them on by passing its access checker to `ensureEditionDefaults`; a
 * build without one keeps the flat team, where every member may do
 * everything.
 *
 * The flag lives on `globalThis`, per process, for the same reason as the
 * provider slots in `providers/edition-state.ts`: Next.js dev loads each
 * route graph in its own module registry, so a module-scoped flag set by one
 * graph would be invisible to the next. Tests keep module-scoped state, so
 * one file's setting never leaks into another file in the same worker.
 *
 * Dependency-free on purpose: `lib/env.ts` reads it.
 */
interface BuildFeaturesStore {
  on: boolean;
}

const globalForBuildFeatures = globalThis as unknown as {
  __onecliBuildFeatures?: BuildFeaturesStore;
};

const store: BuildFeaturesStore =
  process.env.NODE_ENV === "test"
    ? { on: false }
    : (globalForBuildFeatures.__onecliBuildFeatures ??= { on: false });

/** Called by `ensureEditionDefaults` once the access checker is installed. */
export const markBuildFeaturesOn = (): void => {
  store.on = true;
};

/** Whether `markBuildFeaturesOn` ran in this process. */
export const buildFeaturesOn = (): boolean => store.on;
