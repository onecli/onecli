import type { z } from "zod";
import type {
  authKeySchema,
  createAuthKeyBodySchema,
  createMachineBodySchema,
  createdAuthKeySchema,
  machineSchema,
  updateMachineBodySchema,
} from "@onecli/api/lib/openapi/machines";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  type V2Page,
} from "./v2-client";

/**
 * `/v2` machine identities and their auth keys. A machine belongs to one
 * vault, holds auth keys, and may only start agent sessions on its vault:
 * a CI job, a server, a sandbox.
 *
 * An auth key's own text is in one answer only, the one that makes it
 * (`CreatedAuthKey.key`). No read returns it, and nothing here stores it.
 */
/** `createdBy.left`: the person who connected it is no longer an active
 *  member. */
export type Machine = z.infer<typeof machineSchema>;
/** `expiresAt` null: no end. The key stops by itself after 90 days
 *  unused. */
export type AuthKey = z.infer<typeof authKeySchema>;
export type CreatedAuthKey = z.infer<typeof createdAuthKeySchema>;
export type NewMachine = z.input<typeof createMachineBodySchema>;
/** A new name, a new description, a pause or a turn on: any of them. */
export type MachineChange = z.input<typeof updateMachineBodySchema>;
/** A key is named, and has no end. */
export type NewAuthKey = z.input<typeof createAuthKeyBodySchema>;

/** The page size the lists ask for: the API's own default. */
export const MACHINES_PAGE_SIZE = 50;

const machineUrl = (id: string) => `/machines/${encodeURIComponent(id)}`;
const authKeysUrl = (id: string) => `${machineUrl(id)}/auth-keys`;

/** One page of a vault's machines, newest first. `limit`: the page size,
 *  for a read that needs only the first rows. */
export const listOfVault = (
  vaultId: string,
  cursor: string | null = null,
  limit: number = MACHINES_PAGE_SIZE,
): Promise<V2Page<Machine>> =>
  v2Page<Machine>(`/vaults/${encodeURIComponent(vaultId)}/machines`, {
    cursor: cursor ?? undefined,
    limit: String(limit),
  });

export const get = (id: string): Promise<Machine> =>
  v2Get<Machine>(machineUrl(id));

/**
 * Makes a vault's machine, with no auth key yet. `idempotencyKey` makes a
 * repeated try (a second click, a lost answer) make one machine: its
 * answer holds no secret, so the API may keep it for the replay.
 */
export const create = (
  vaultId: string,
  machine: NewMachine,
  idempotencyKey: string,
): Promise<Machine> =>
  v2Post<Machine>(`/vaults/${encodeURIComponent(vaultId)}/machines`, machine, {
    idempotencyKey,
  });

/** Renames, describes, pauses or turns on a machine. */
export const change = (id: string, body: MachineChange): Promise<Machine> =>
  v2Patch<Machine>(machineUrl(id), body);

/** Deletes a machine: its auth keys are revoked and the agent sessions it
 *  started end (204). */
export const remove = (id: string): Promise<void> => v2Delete(machineUrl(id));

/** One page of a machine's auth keys, newest first. Expired keys are
 *  listed, revoked keys are not. */
export const listAuthKeys = (
  id: string,
  cursor: string | null = null,
): Promise<V2Page<AuthKey>> =>
  v2Page<AuthKey>(authKeysUrl(id), { cursor: cursor ?? undefined });

/**
 * Makes an auth key for a machine. No `Idempotency-Key` is sent: the API
 * refuses one on this call, so that no copy of the answer (which holds the
 * key) is stored.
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
