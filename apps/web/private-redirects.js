// The private build's own redirect rules, when it has them. Plain
// JavaScript, as `screens-redirects.js` is: `next.config.js` runs in plain
// Node and cannot load TypeScript.
//
// `src/private/redirects.js` exports `PRIVATE_REDIRECTS`, a plain array of
// rules for pages only the private build has. A build without that folder
// (the open-source build) has no such pages, so it gets no rules and their old
// addresses answer 404 like any other unknown address.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** @typedef {import("./screens-redirects.js").RedirectRule} RedirectRule */

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The rules in `<dir>/redirects.js`, or none when the file is absent.
 *
 * @param {string} [dir] the private folder; tests pass a temporary one
 * @returns {Promise<readonly RedirectRule[]>}
 */
export const loadPrivateRedirects = async (
  dir = path.join(HERE, "src", "private"),
) => {
  const file = path.join(dir, "redirects.js");
  if (!existsSync(file)) return [];
  const mod = await import(pathToFileURL(file).href);
  return mod.PRIVATE_REDIRECTS ?? [];
};
