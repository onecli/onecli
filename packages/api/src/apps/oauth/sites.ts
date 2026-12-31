/** A site as an app lists it for a token. */
export interface ReachedSite {
  id: string;
  name?: string | null;
}

/**
 * The sites one sign-in reaches, as connection metadata: their ids, sorted
 * and each once, and a short name for them all. For an app that lets a
 * person pick sites (Atlassian, Webflow), where one address can hold several
 * logins. Empty for no sites: the app did not say.
 */
export const sitesMetadata = (
  sites: readonly ReachedSite[],
): { siteIds?: string[]; workspaceName?: string } => {
  // An app can list one site more than once (Atlassian, for each product).
  const names = new Map(sites.map(({ id, name }) => [id, name]));
  if (names.size === 0) return {};
  const siteIds = [...names.keys()].sort();
  const first = siteIds.map((id) => names.get(id)).find(Boolean);
  const more = siteIds.length - 1;
  return {
    siteIds,
    ...(first && {
      workspaceName: more > 0 ? `${first} and ${more} more` : first,
    }),
  };
};
