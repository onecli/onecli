import { apiGet } from "./client";
import type { OrgMembership } from "./types";

/** The caller's standing in the current org (display only). */
export const membership = () => apiGet<OrgMembership>("/v1/org/membership");
