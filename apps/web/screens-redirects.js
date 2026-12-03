// The old organization URLs, mapped onto the 3.0 screens (core screens
// plan, section 3, "Old URLs"). Plain JavaScript so `next.config.js` can
// import it: `redirects()` runs before the file router and cannot load
// TypeScript from `src`.
//
// Switched on: `next.config.js` puts these first in `redirects()`.
// `src/screens-redirects.test.ts` holds them to the plan.

/**
 * @typedef {object} RedirectRule
 * @property {string} source
 * @property {string} destination
 * @property {boolean} permanent
 * @property {{ type: "query", key: string, value: string }[]} [has]
 */

/**
 * The old people and sign-in pages, onto their 3.0 Settings pages.
 * Domains live on the sign-in page.
 *
 * @type {readonly (readonly [string, string])[]}
 */
export const ORG_PAGE_MOVES = [
  ["team", "settings/members"],
  ["groups", "settings/groups"],
  ["settings/domains", "settings/sign-in"],
  // Organization rules, onto the Rules page under Settings. `policy` is its
  // older alias.
  ["settings/policy", "settings/rules"],
  ["policy", "settings/rules"],
];

/**
 * The old Settings modal pages that have a 3.0 page, as `?settings=<id>`
 * on any organization page.
 *
 * @type {readonly (readonly [string, string])[]}
 */
export const MODAL_PAGE_MOVES = [
  ["members", "settings/members"],
  ["security", "settings/sign-in"],
  ["api-keys", "settings/api-keys"],
  ["shared-apps", "settings/apps"],
  ["workspaces", "vaults"],
  ["general", "settings/general"],
  ["rules", "settings/rules"],
];

/**
 * In order, first match wins, and Next applies them again to the address
 * a rule answers with. So the first rule moves every old address under the
 * short form, and the rest move the pages that have no screen of their own.
 *
 * Not permanent: a cached 308 would outlive a second move.
 *
 * @type {readonly RedirectRule[]}
 */
export const ORG_TO_SCREENS_REDIRECTS = [
  // The bare `/org/<id>` goes to the overview. A bare `/org` names no
  // organization and is not matched.
  { source: "/org/:orgId", destination: "/o/:orgId", permanent: false },
  // The old people and sign-in pages, before the rule below moves them
  // to an `/o` address of the same name that has no page.
  ...ORG_PAGE_MOVES.map(([from, to]) => ({
    source: `/org/:orgId/${from}`,
    destination: `/o/:orgId/${to}`,
    permanent: false,
  })),
  // Every other page under it, to the `/o` address of the same name.
  {
    source: "/org/:orgId/:path+",
    destination: "/o/:orgId/:path+",
    permanent: false,
  },
  // `?settings=members` or `?settings=security` over any organization
  // page opens its 3.0 page instead of the modal. Next carries the rest
  // of the query along, so the destination sets `settings` to empty: that
  // opens no modal and cannot match again (no loop).
  ...MODAL_PAGE_MOVES.map(([page, to]) => ({
    source: "/o/:orgId/:path*",
    has: [
      { type: /** @type {const} */ ("query"), key: "settings", value: page },
    ],
    destination: `/o/:orgId/${to}?settings=`,
    permanent: false,
  })),
  // `?settings=profile` is the person's own page, outside the organization.
  {
    source: "/o/:orgId/:path*",
    has: [
      {
        type: /** @type {const} */ ("query"),
        key: "settings",
        value: "profile",
      },
    ],
    destination: "/account?settings=",
    permanent: false,
  },
  // The workspaces list is the vaults list.
  {
    source: "/o/:orgId/workspaces",
    destination: "/o/:orgId/vaults",
    permanent: false,
  },
  // The old Settings pages with a 3.0 page under another name.
  {
    source: "/o/:orgId/settings/org-api-keys",
    destination: "/o/:orgId/settings/api-keys",
    permanent: false,
  },
  // Organization credentials have no screen. Both of their
  // old addresses land on the vaults list, with every page under them.
  {
    source: "/o/:orgId/settings/global-connections/:path*",
    destination: "/o/:orgId/vaults",
    permanent: false,
  },
  {
    source: "/o/:orgId/global-connections/:path*",
    destination: "/o/:orgId/vaults",
    permanent: false,
  },
];
