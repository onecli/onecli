// `@private/org-banners` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). No plan and no payments: nothing to warn about,
// so the screens draw no banner and leave no gap.
export const OrgBanners = (): null => null;
