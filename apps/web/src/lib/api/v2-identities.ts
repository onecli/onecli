import type { z } from "zod";
import type {
  authKeySchema,
  createAuthKeyBodySchema,
  createIdentityBodySchema,
  createdAuthKeySchema,
  identitySchema,
  updateIdentityBodySchema,
} from "@onecli/api/lib/openapi/identities";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  type V2Page,
} from "./v2-client";

/**
 * `/v2` identities and their auth keys. An identity holds auth keys and
 * may only start agent sessions: a vault's identity on its vault, a
 * person's computer on the vaults its person can use. A computer is made
 * only by `onecli login`, so nothing here makes one.
 *
 * An auth key's own text is in one answer only, the one that makes it
 * (`CreatedAuthKey.key`). No read returns it, and nothing here stores it.
 */
export type Identity = z.infer<typeof identitySchema>;
export type IdentityKind = Identity["kind"];
export type AuthKey = z.infer<typeof authKeySchema>;
export type CreatedAuthKey = z.infer<typeof createdAuthKeySchema>;
export type NewIdentity = z.input<typeof createIdentityBodySchema>;
/** A new name, a new description, a pause or a turn on: any of them. */
export type IdentityChange = z.input<typeof updateIdentityBodySchema>;
export type NewAuthKey = z.input<typeof createAuthKeyBodySchema>;

/** The page size the lists ask for: the API's own default. */
export const IDENTITIES_PAGE_SIZE = 50;

const identityUrl = (id: string) => `/identities/${encodeURIComponent(id)}`;
const authKeysUrl = (id: string) => `${identityUrl(id)}/auth-keys`;

/**
 * One page of a vault's identities, newest first. `vault`: the identities
 * that belong to it. `computer`: the computers of the people who can use
 * it. Two lists, each with its own pages.
 */
export const listOfVault = (
  vaultId: string,
  { kind, cursor = null }: { kind: IdentityKind; cursor?: string | null },
): Promise<V2Page<Identity>> =>
  v2Page<Identity>(`/vaults/${encodeURIComponent(vaultId)}/identities`, {
    kind,
    cursor: cursor ?? undefined,
    limit: String(IDENTITIES_PAGE_SIZE),
  });

/** One page of the person's own computers, newest first. `limit`: the
 *  page size, the API's own default when left out. */
export const listOwnComputers = (
  cursor: string | null = null,
  limit?: number,
): Promise<V2Page<Identity>> =>
  v2Page<Identity>("/computers", {
    cursor: cursor ?? undefined,
    limit: limit === undefined ? undefined : String(limit),
  });

export const get = (id: string): Promise<Identity> =>
  v2Get<Identity>(identityUrl(id));

/**
 * Makes a vault's identity, with no auth key yet. `idempotencyKey` makes a
 * repeated try (a second click, a lost answer) make one identity: its
 * answer holds no secret, so the API may keep it for the replay.
 */
export const create = (
  vaultId: string,
  identity: NewIdentity,
  idempotencyKey: string,
): Promise<Identity> =>
  v2Post<Identity>(
    `/vaults/${encodeURIComponent(vaultId)}/identities`,
    identity,
    { idempotencyKey },
  );

/** Renames, describes, pauses or turns on a vault's identity or a
 *  computer. */
export const change = (id: string, body: IdentityChange): Promise<Identity> =>
  v2Patch<Identity>(identityUrl(id), body);

/** Deletes a vault's identity, or removes a computer: its auth keys are
 *  revoked and the agent sessions it started end (204). */
export const remove = (id: string): Promise<void> => v2Delete(identityUrl(id));

/** One page of an identity's auth keys, newest first. Expired keys are
 *  listed, revoked keys are not. */
export const listAuthKeys = (
  id: string,
  cursor: string | null = null,
): Promise<V2Page<AuthKey>> =>
  v2Page<AuthKey>(authKeysUrl(id), { cursor: cursor ?? undefined });

/**
 * Makes an auth key for a vault's identity. No `Idempotency-Key` is sent:
 * the API refuses one on this call, so that no copy of the answer (which
 * holds the key) is stored.
 */
export const createAuthKey = (
  id: string,
  authKey: NewAuthKey,
): Promise<CreatedAuthKey> => v2Post<CreatedAuthKey>(authKeysUrl(id), authKey);

/**
 * Turns an auth key off for good. The agent sessions it started keep
 * running, unless `endSessions`. The option is in the query: a body on
 * DELETE has no defined meaning (RFC 9110, section 9.3.5).
 */
export const revokeAuthKey = (
  id: string,
  keyId: string,
  { endSessions }: { endSessions: boolean },
): Promise<void> =>
  v2Delete(
    `${authKeysUrl(id)}/${encodeURIComponent(keyId)}${endSessions ? "?endSessions=true" : ""}`,
  );
