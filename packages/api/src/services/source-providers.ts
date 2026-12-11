/**
 * The one door to what a source's provider means for a session.
 *
 * The password managers the gateway pairs, by the name it writes in
 * `external_sources.provider`, and how each reaches an agent session.
 *
 * `sessionsCanList` true: the gateway asks this source for a credential
 * only for a session that lists it. false: the source is read through keys
 * that point at it, by every session that has the key, and listing it on a
 * session does nothing, so no write may give it to one.
 *
 * `source-providers.test.ts` reads the gateway's own provider
 * names and fails when one is missing here.
 */
export const SOURCE_PROVIDERS = {
  bitwarden: { name: "Bitwarden", sessionsCanList: true },
  onepassword: { name: "1Password", sessionsCanList: false },
  keepersecurity: { name: "Keeper Security", sessionsCanList: false },
} as const satisfies Record<string, { name: string; sessionsCanList: boolean }>;

const knownProvider = (
  provider: string,
): provider is keyof typeof SOURCE_PROVIDERS =>
  Object.hasOwn(SOURCE_PROVIDERS, provider);

/**
 * Whether an agent session can list a source of this provider. A provider
 * this build does not know cannot be listed: nothing says the gateway
 * would read it for a session.
 */
export const sessionsCanListSource = (provider: string): boolean =>
  knownProvider(provider) && SOURCE_PROVIDERS[provider].sessionsCanList;

/** The provider as a person reads it. One the build does not know: as stored. */
export const sourceProviderName = (provider: string): string =>
  knownProvider(provider) ? SOURCE_PROVIDERS[provider].name : provider;

/** The issue of a write that gives a session a source it cannot list. */
export const SOURCE_NOT_LISTABLE = "source_not_listable";
