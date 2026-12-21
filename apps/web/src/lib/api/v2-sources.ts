import type { z } from "zod";
import type {
  sourceDetailsSchema,
  sourceEntrySchema,
  sourceSchema,
} from "@onecli/api/lib/openapi/sources";
import type { SourceInput } from "@onecli/api/validations/source-ref";
import type { SourceCheckResult } from "@onecli/api/lib/gateway-sources";
import type { SourceConnectInput } from "@onecli/api/services/external-source-service";
import type { keySourceSchema } from "@onecli/api/lib/openapi/services";
import { v2Delete, v2Get, v2Page, v2Post, type V2Page } from "./v2-client";

/**
 * `/v2/vaults/{id}/sources` and `/v2/sources/{id}`: the secret managers
 * connected to a vault, how to connect and disconnect one, what it holds
 * (names only) and whether a reference in it can be read. No answer ever
 * carries a value, and what was typed to connect is never sent back.
 */

/** A secret manager connected to one vault. */
export type VaultSource = z.infer<typeof sourceSchema>;

/** Why a connected source cannot be reached right now. */
export type SourceProblem = NonNullable<SourceDetails["live"]["problem"]>;

/** One source as `GET /v2/sources/{id}` answers: plus whether it answers. */
export type SourceDetails = z.infer<typeof sourceDetailsSchema>;

/** What is typed to connect each secret manager: the API's own type. */
export type { SourceConnectInput };

/**
 * A folder, an item or a field in a secret manager. Names only. A field
 * carries the `ref` a key stores to read its value.
 */
export type SourceEntry = z.infer<typeof sourceEntrySchema>;

/** Where a new value is read: a picked item of a connected source. */
export type KeySource = SourceInput;

/** Where a key reads its value, as a service answer says it. */
export type ServiceSource = z.infer<typeof keySourceSchema>;

/** A key's value: pasted, or read from a source. Exactly one of the two. */
export type KeyValueInput = { value: string } | { source: KeySource };

/** The body part for a key's value: the picked source, or the pasted
 *  value trimmed (a pasted key often ends with a line break). */
export const keyValueOf = (
  value: string,
  source: KeySource | null,
): KeyValueInput => (source ? { source } : { value: value.trim() });

/** What a check of a reference found: the API's own type. */
export type { SourceCheckResult };

const vaultSources = (vaultId: string) =>
  `/vaults/${encodeURIComponent(vaultId)}/sources`;
const sourceUrl = (id: string) => `/sources/${encodeURIComponent(id)}`;

/** The secret managers connected to one vault, newest first. */
export const list = (vaultId: string): Promise<V2Page<VaultSource>> =>
  v2Page<VaultSource>(vaultSources(vaultId));

/** One source, with whether it can be reached now. */
export const get = (id: string): Promise<SourceDetails> =>
  v2Get<SourceDetails>(sourceUrl(id));

/**
 * Connects a secret manager to the vault, or replaces the vault's
 * connection to it. What was typed goes in the body and nowhere else.
 */
export const connect = (
  vaultId: string,
  input: SourceConnectInput,
): Promise<VaultSource> => v2Post<VaultSource>(vaultSources(vaultId), input);

export const disconnect = (id: string): Promise<void> =>
  v2Delete(sourceUrl(id));

export interface EntriesQuery {
  /** An entry id from a previous answer: list what is inside it. */
  parent?: string;
  /** Names that contain it, or for a search provider, the website. */
  search?: string;
  cursor?: string;
}

/** One page of what a source holds, by name. */
export const entries = (
  id: string,
  { parent, search, cursor }: EntriesQuery = {},
): Promise<V2Page<SourceEntry>> =>
  v2Page<SourceEntry>(`${sourceUrl(id)}/entries`, { parent, search, cursor });

/** Whether `ref` can be read and sent. Never a value. A refusal throws. */
export const check = (id: string, ref: string): Promise<{ found: true }> =>
  v2Post<{ found: true }>(`${sourceUrl(id)}/checks`, { ref });
