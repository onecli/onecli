import type { z } from "zod";
import type { createdKeySchema, keySchema } from "@onecli/api/lib/openapi/keys";
import { v2Delete, v2Page, v2Post, type V2Page } from "./v2-client";

/**
 * `/v2/keys`: the person's own API keys in the organization of the URL.
 * `keys.ts` beside this file is the query key factory, an unrelated thing.
 *
 * A key's own text is in one answer only, the one that makes it
 * (`CreatedKey.key`). No read returns it, and nothing here stores it.
 */
export type Key = z.infer<typeof keySchema>;
export type CreatedKey = z.infer<typeof createdKeySchema>;
export type KeyPermission = Key["permissions"][number];

export interface NewKey {
  name: string;
  permissions: KeyPermission[];
  /** 1 to 365, or null for a key that does not expire. */
  expiresInDays: number | null;
}

/** One page of the person's live keys, newest first. */
export const list = (cursor: string | null = null): Promise<V2Page<Key>> =>
  v2Page<Key>("/keys", { cursor: cursor ?? undefined });

/**
 * Makes a key. No `Idempotency-Key` is sent: the API refuses one on this
 * call, so that no copy of the answer (which holds the key) is stored.
 */
export const create = (key: NewKey): Promise<CreatedKey> =>
  v2Post<CreatedKey>("/keys", key);

/**
 * Turns a key off for good. The auth keys it made keep working, unless
 * `revokeAuthKeys`: the API's own default leaves them, and the dashboard
 * asks, with the box ticked.
 */
export const revoke = (
  id: string,
  { revokeAuthKeys }: { revokeAuthKeys: boolean },
): Promise<void> =>
  v2Delete(
    `/keys/${encodeURIComponent(id)}${revokeAuthKeys ? "?revokeAuthKeys=true" : ""}`,
  );

/**
 * "Confirm it's you": checks the person's password again, so for 10
 * minutes this session may make a key.
 */
export const confirm = (password: string): Promise<void> =>
  v2Post<void>("/session/confirmation", { password });
