import type { Me } from "@onecli/api/lib/openapi/me";
import { v2Get, v2Patch } from "./v2-client";

export type { Me };

/**
 * `/v2/me` is the one `/v2` path that names no organization and no
 * workspace. A person's own list must not depend on the organization in the
 * URL: `apiFetch` would send the URL's ids, and the API refuses the whole
 * call (401) when the person is not in that organization, so a page could
 * never tell "not yours" from "signed out". The list of organizations is
 * what a page checks its URL against. Renaming yourself belongs to no
 * organization either. Every other `/v2` call keeps the organization
 * (`v2-scope.test.ts` pins that).
 */
const UNSCOPED: RequestInit = {
  headers: { "X-Organization-Id": "", "X-Workspace-Id": "" },
};

/** `GET /v2/me`: the caller and their active organizations. */
export const get = () => v2Get<Me>("/me", UNSCOPED);

/** What `PATCH /v2/me` answers: you, renamed. */
export type MeUser = Pick<Me["user"], "id" | "email" | "name">;

/** `PATCH /v2/me`: your own name. Session only. */
export const update = (name: string) =>
  v2Patch<MeUser>("/me", { name }, UNSCOPED);
