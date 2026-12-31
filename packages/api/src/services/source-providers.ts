import {
  SOURCE_PROVIDER_IDS,
  isSourceProvider,
  type SourceProvider,
} from "../validations/source-ref";

/**
 * The secret managers a vault can connect as a source, as the API speaks
 * of them. A new provider is one row here, its reference rules in
 * `validations/source-ref.ts`, its connect body in `lib/openapi/sources.ts`,
 * and its module in the gateway (`source-providers.test.ts` holds the rows
 * to the gateway's own list).
 *
 * `browse`: its entries can be listed level by level (1Password: vaults,
 * items, fields. Bitwarden: projects, secrets). Names, never a value.
 */
export interface SourceProviderSpec {
  browse: boolean;
}

export const SOURCE_PROVIDERS: Record<SourceProvider, SourceProviderSpec> = {
  onepassword: { browse: true },
  bitwarden: { browse: true },
};

export { SOURCE_PROVIDER_IDS, isSourceProvider, type SourceProvider };

/**
 * Whether a person can browse `provider`. A row the gateway wrote for a
 * provider this build does not know is listed, and offers no picker.
 */
export const canBrowse = (provider: string): boolean =>
  isSourceProvider(provider) && SOURCE_PROVIDERS[provider].browse;

/**
 * The issue of a session write that still names a secret manager. Agent
 * sessions no longer take sources: a key that points at an item in one is
 * given to a session like any other key.
 */
export const SOURCE_NOT_LISTABLE = "source_not_listable";
