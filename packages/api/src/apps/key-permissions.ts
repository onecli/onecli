// Where a person changes what an app's key may do. A key's permissions are
// set at its app, so the dashboard sends the person there and then reads
// them again. Each app says where in its own definition (`KeyGrant`).
//
// Pure (the app registry only), and built from what a connection's metadata
// may show: never from its credentials.

import { keyGrantOf } from "./missing-permissions";

export interface KeyPermissions {
  /** The page at the app where they are set. Null: it has no address of its
   *  own, and they can still be read again. */
  page: string | null;
  /** What the link to the page says, for an app with words of its own. */
  linkText: string | null;
  /** What to change there, for a key that is not given a permission itself. */
  change: string | null;
}

/**
 * Where the permissions of `provider`'s key are set. Null for an app that is
 * signed in to, and for one whose keys cannot be asked what they may do.
 * `keyUser` is the provider user the key belongs to, when it is known.
 */
export const keyPermissionsOf = (
  provider: string,
  keyUser: string | null,
): KeyPermissions | null => {
  const grant = keyGrantOf(provider);
  if (!grant) return null;
  const { page, words } = grant;
  return {
    page: typeof page === "function" ? page(keyUser) : page,
    linkText: words?.link ?? null,
    change: words?.change ?? null,
  };
};
