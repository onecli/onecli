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
 * items, fields; Keeper: records, fields). `search`: an item is found by a word, here a website
 * (Bitwarden). Either way the answer carries names, never a value.
 */
export interface SourceProviderSpec {
  capabilities: { browse: boolean; search: boolean };
}

export const SOURCE_PROVIDERS: Record<SourceProvider, SourceProviderSpec> = {
  onepassword: {
    capabilities: { browse: true, search: false },
  },
  bitwarden: {
    capabilities: { browse: false, search: true },
  },
  keepersecurity: {
    capabilities: { browse: true, search: false },
  },
};

export { SOURCE_PROVIDER_IDS, isSourceProvider, type SourceProvider };

/**
 * What a provider the build does not know can do: nothing. A row the
 * gateway wrote for a provider this build lost is listed, and offers no
 * picker.
 */
const NO_CAPABILITIES = { browse: false, search: false } as const;

export const sourceCapabilities = (
  provider: string,
): SourceProviderSpec["capabilities"] =>
  isSourceProvider(provider)
    ? SOURCE_PROVIDERS[provider].capabilities
    : NO_CAPABILITIES;

/**
 * The issue of a session write that still names a secret manager. Agent
 * sessions no longer take sources: a key that points at an item in one is
 * given to a session like any other key.
 */
export const SOURCE_NOT_LISTABLE = "source_not_listable";
