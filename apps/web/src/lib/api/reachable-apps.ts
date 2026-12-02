import { apiGet } from "./client";

// The workspace-scoped read behind the connect-picker filter. Editing the
// org's list is not here: that page and its routes come with the build.

/**
 * The apps the current workspace may reach. `restricted:false` (no filter
 * in this build, or an "open" org) means every app.
 */
export interface ReachableApps {
  restricted: boolean;
  providers: string[];
}

/** Workspace-scoped: the apps this workspace may connect. */
export const available = () => apiGet<ReachableApps>("/v1/apps/available");
