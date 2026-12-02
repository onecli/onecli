import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import {
  matchHas,
  prepareDestination,
} from "next/dist/shared/lib/router/utils/prepare-destination";
import config from "../next.config.js";

/**
 * Follows `next.config.js` `redirects()` the way the server does, with
 * Next's own matcher (path-to-regexp, custom param patterns included), so
 * the tests check the rules Next runs and not a copy of its syntax.
 */

export interface Redirect {
  source: string;
  destination: string;
  permanent: boolean;
  has?: { type: "query"; key: string; value?: string }[];
}

export const liveRedirects = async (): Promise<Redirect[]> => {
  const fn = (config as { redirects?: () => Promise<Redirect[]> }).redirects;
  if (!fn) throw new Error("next.config.js lost its redirects()");
  return fn();
};

/** One pass: the first matching rule's answer, or null. A query on
 *  `path` is matched by `has` and carried along, as the server does. */
export const step = (
  rules: readonly Redirect[],
  path: string,
): string | null => {
  const [pathname = "", search = ""] = path.split("?", 2);
  const query = Object.fromEntries(new URLSearchParams(search));
  for (const rule of rules) {
    let params = getPathMatch(rule.source, {
      removeUnnamedParams: true,
      strict: true,
    })(pathname);
    if (params === false) continue;
    if (rule.has) {
      const hasParams = matchHas(
        { headers: {} } as Parameters<typeof matchHas>[0],
        query,
        rule.has,
      );
      if (hasParams === false) continue;
      params = { ...params, ...hasParams };
    }
    const { parsedDestination } = prepareDestination({
      appendParamsToQuery: false,
      destination: rule.destination,
      params,
      query,
    });
    const qs = new URLSearchParams(
      Object.entries(parsedDestination.query).map(([k, v]) => [
        k,
        String(v ?? ""),
      ]),
    ).toString();
    return qs
      ? `${parsedDestination.pathname}?${qs}`
      : (parsedDestination.pathname ?? "");
  }
  return null;
};

/** Follows the rules until none matches, as a browser would. Throws on a
 *  loop, so a rule that sends an address back to itself fails the test. */
export const land = (rules: readonly Redirect[], path: string): string => {
  let at = path;
  for (let hop = 0; hop < 6; hop++) {
    const next = step(rules, at);
    if (next === null) return at;
    at = next;
  }
  throw new Error(`redirect loop from ${path}`);
};
