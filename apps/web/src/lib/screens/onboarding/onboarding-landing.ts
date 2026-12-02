import { onboardingPath } from "@/lib/navigation";

/** The fields of `GET /v1/auth/session` that decide the first landing. */
export interface SessionLanding {
  workspaceId?: unknown;
  organizationId?: unknown;
  madeOwnOrganization?: unknown;
}

const isId = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/**
 * Where a brand-new account starts: the first-run steps, for the vault the
 * session just made. Null for everyone else, who lands where they always
 * did.
 *
 * The session says `madeOwnOrganization: true` only on the one request
 * that made the person's own organization. Anything but that exact answer
 * (the field missing, `false`, a string) is not a new account. This only
 * picks a page: it gives nobody access to anything.
 */
export const onboardingLanding = (session: SessionLanding): string | null =>
  session.madeOwnOrganization === true &&
  isId(session.organizationId) &&
  isId(session.workspaceId)
    ? onboardingPath(session.organizationId, session.workspaceId)
    : null;
