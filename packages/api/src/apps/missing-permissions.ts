// Which of an app's permissions a connection was NOT granted.
//
// Consent screens (Google's in particular) let the user untick individual
// permissions, and the token exchange still succeeds with the narrower grant.
// The connection then half-works: e.g. a Google Drive connection without
// `drive.readonly` cannot list folders it didn't create. The dashboard uses
// this to flag the connection and offer a reconnect.
//
// An app given credentials is not granted anything when it connects: what
// the credentials may do is set at the provider. Where the provider can be
// asked, the answer is kept in the grant and read the same way.
//
// CLIENT-SAFE: imported by client components, so it stays pure (registry +
// types only, no DB, crypto, or service imports).

import { GOOGLE_SCOPE } from "./oauth/google";
import type { KeyGrant, OAuthPermission } from "./types";
import { getApp } from "./registry";

/** One requested permission a grant lacks: the public, app-defined fields. */
export type MissingPermission = Pick<
  OAuthPermission,
  "scope" | "name" | "description"
>;

/** Identity scopes never gate a feature, so their absence isn't flagged. */
const IDENTITY_SCOPES = new Set([
  "openid",
  "email",
  "profile",
  "offline_access",
  `${GOOGLE_SCOPE}userinfo.email`,
  `${GOOGLE_SCOPE}userinfo.profile`,
]);

/**
 * Google scopes that grant everything a NARROWER requested scope does, for
 * grants that hold the broad one instead (connections made while an app still
 * requested it). Only pairs Google's API reference lists interchangeably are
 * here: a sibling such as `contacts.other.readonly` or `youtube.force-ssl` is
 * a separate permission, never implied by its prefix.
 */
const GOOGLE_SUPERSETS: Record<string, readonly string[]> = {
  [`${GOOGLE_SCOPE}drive`]: [
    `${GOOGLE_SCOPE}drive.readonly`,
    `${GOOGLE_SCOPE}drive.file`,
  ],
  [`${GOOGLE_SCOPE}calendar`]: [
    `${GOOGLE_SCOPE}calendar.readonly`,
    `${GOOGLE_SCOPE}calendar.events`,
  ],
};

/**
 * Whether a granted scope satisfies a requested one. Exact match
 * (case-insensitive: Microsoft echoes scopes in its own casing), plus the
 * broader-covers-narrower rules providers actually document:
 * - Google: `<scope>` covers `<scope>.readonly`, and the supersets above.
 * - Microsoft Graph: `X.ReadWrite[.All]` covers `X.Read[.All]`.
 */
export const scopeCovers = (granted: string, wanted: string): boolean => {
  const g = granted.toLowerCase();
  const w = wanted.toLowerCase();
  if (g === w) return true;
  if (g.startsWith(GOOGLE_SCOPE) && w === `${g}.readonly`) return true;
  if (GOOGLE_SUPERSETS[g]?.includes(w)) return true;
  const readWrite = /^(.+)\.readwrite(\.all)?$/.exec(g);
  return (
    readWrite !== null && w === `${readWrite[1]}.read${readWrite[2] ?? ""}`
  );
};

/**
 * What `provider` says of the keys it is given. Undefined for an app that
 * is signed in to, and for one whose provider cannot be asked.
 */
export const keyGrantOf = (provider: string): KeyGrant | undefined => {
  const method = getApp(provider)?.connectionMethod;
  return method && method.type !== "oauth" ? method.grant : undefined;
};

/** The permissions `provider` describes: a sign-in's, or its keys'. */
export const permissionsOf = (provider: string): readonly OAuthPermission[] => {
  const method = getApp(provider)?.connectionMethod;
  return (
    (method?.type === "oauth"
      ? method.permissions
      : method?.grant?.permissions) ?? []
  );
};

/**
 * `provider`'s requested, described, non-identity permissions whose scope
 * passes `keep`, once per scope (an app may describe one scope twice, e.g.
 * HubSpot's `tickets` for read and write). Only scopes the app both requests
 * (`defaultScopes`, `expectedScopes`) and describes (`permissions`) can ever
 * come back, so an arbitrary scope string can't surface text that isn't the
 * app's own.
 */
export const describeScopes = (
  provider: string,
  keep: (scope: string) => boolean,
): MissingPermission[] => {
  const method = getApp(provider)?.connectionMethod;
  // Credentials request nothing: every permission the app lists counts.
  // A scope a grant can come back without is asked for like the rest.
  const requested =
    method?.type === "oauth"
      ? new Set([
          ...(method.defaultScopes ?? []),
          ...(method.expectedScopes ?? []),
        ])
      : null;
  const seen = new Set<string>();
  return permissionsOf(provider).flatMap(({ scope, name, description }) => {
    if (
      seen.has(scope) ||
      requested?.has(scope) === false ||
      IDENTITY_SCOPES.has(scope) ||
      !keep(scope)
    ) {
      return [];
    }
    seen.add(scope);
    return [{ scope, name, description }];
  });
};

/**
 * Whether the app's sign-in asks for nothing: what a connection holds is
 * set on the app at the provider (Zoom, monday.com, Attio, a GitHub App).
 * Signing in again then gives the same, until the app there is changed.
 */
export const setAtProvider = (provider: string): boolean => {
  const method = getApp(provider)?.connectionMethod;
  return (
    method?.type === "oauth" &&
    (method.defaultScopes ?? []).length === 0 &&
    (method.expectedScopes ?? []).length > 0
  );
};

/**
 * A stored grant as one scope per entry. Grants from before a provider's
 * scope string was parsed correctly can hold one comma- or space-joined
 * entry (monday.com's did).
 */
export const grantedScopesOf = (
  grantedScopes: readonly string[] | null | undefined,
): string[] =>
  (grantedScopes ?? []).flatMap((s) => s.split(/[\s,]+/).filter(Boolean));

/**
 * The described permissions `provider` asks for that `grantedScopes` lacks.
 * An empty grant list means the provider didn't report scopes: nothing can be
 * concluded, so nothing is flagged. The same for credentials whose provider
 * was not asked what they may do (`KeyGrant.checked`).
 */
export const missingPermissions = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): MissingPermission[] => {
  const granted = grantedScopesOf(grantedScopes);
  if (granted.length === 0) return [];
  const grant = keyGrantOf(provider);
  if (grant && !granted.includes(grant.checked)) return [];
  return describeScopes(
    provider,
    (scope) => !granted.some((g) => scopeCovers(g, scope)),
  );
};

/** Whether a connection lacks a specific requested scope (feature gates like
 * the Drive folder picker ask about the one scope they need). */
export const lacksScope = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
  scope: string,
): boolean =>
  missingPermissions(provider, grantedScopes).some((p) => p.scope === scope);
