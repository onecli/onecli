/**
 * Policy phrasing helpers. Dependency-free beyond the build's answers, so it
 * is safe to import from routes, middleware, or a standalone startup entry.
 */
import { buildCapability } from "./build-capabilities";

/** Whether a refusal of a feature this build lacks says where to find it.
 * The shared policy service phrases capability rejections as OneCLI Cloud
 * pointers there (byte-identical messages everywhere else). */
export const rejectionsPointToCloud = (): boolean =>
  buildCapability("rejectionsPointToCloud");
