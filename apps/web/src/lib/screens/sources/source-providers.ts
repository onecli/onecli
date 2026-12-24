/**
 * The secret managers this dashboard knows, one row each. A new provider
 * is one row here, one connect form and one picker, both named in
 * `source-provider-ui.ts`.
 * Words only, so any screen may read it without pulling in a dialog.
 */

export const SOURCE_PROVIDERS = [
  "onepassword",
  "bitwarden",
  "keepersecurity",
] as const;
export type SourceProviderId = (typeof SOURCE_PROVIDERS)[number];

export interface SourceProviderInfo {
  name: string;
  icon: string;
  /** Where to read how to make what the connect form asks for. */
  guide: string;
}

export const SOURCE_PROVIDER_INFO: Record<
  SourceProviderId,
  SourceProviderInfo
> = {
  onepassword: {
    name: "1Password",
    icon: "/icons/onepassword.svg",
    guide: "https://developer.1password.com/docs/service-accounts/",
  },
  bitwarden: {
    name: "Bitwarden",
    icon: "/icons/bitwarden.svg",
    guide: "https://onecli.sh/docs/vaults/bitwarden",
  },
  keepersecurity: {
    name: "Keeper Security",
    icon: "/icons/keeper-security.png",
    guide:
      "https://docs.keeper.io/keeperpam/secrets-manager/integrations/onecli-external-source",
  },
};

export const isSourceProvider = (
  provider: string,
): provider is SourceProviderId =>
  SOURCE_PROVIDERS.some((known) => known === provider);

/** `?source=` as a list takes it: a provider this build knows, else none. */
export const sourceProviderFrom = (
  raw: string | null,
): SourceProviderId | null =>
  raw !== null && isSourceProvider(raw) ? raw : null;

/** The provider by its own name, or the API's word for one this build does
 *  not know. */
export const sourceName = (provider: string): string =>
  isSourceProvider(provider) ? SOURCE_PROVIDER_INFO[provider].name : provider;

/** Its mark, when this build has one. */
export const sourceIcon = (provider: string): string | null =>
  isSourceProvider(provider) ? SOURCE_PROVIDER_INFO[provider].icon : null;
