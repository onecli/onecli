// The rules scripts/openapi.test.mjs holds the `/v2` OpenAPI file to. Pure
// functions over parsed JSON, so each rule can be shown to fail on a sample.

/** The word no part of the public API may use. Built so this file does not match a plain grep. */
export const BANNED_WORD = ["pro", "file"].join("");

/**
 * Every place in the document holding the banned word: object keys (paths,
 * field names, schema names) and string values (descriptions, enum values
 * such as error codes), case-insensitive. Each hit is a JSON pointer.
 */
export const bannedWordHits = (doc, word = BANNED_WORD) => {
  const needle = word.toLowerCase();
  const hits = [];
  const walk = (value, pointer) => {
    if (typeof value === "string") {
      if (value.toLowerCase().includes(needle)) hits.push(`${pointer} (value)`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${pointer}/${i}`));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        const child = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        if (key.toLowerCase().includes(needle)) hits.push(`${child} (key)`);
        walk(v, child);
      }
    }
  };
  walk(doc, "");
  return hits;
};

/**
 * Mounted `/v2` routes the document does not describe: each one was added
 * with a plain `app.get` (or post, put, ...) instead of `app.openapi`.
 * `routes` is `[{ method, path }]` with `{param}` paths.
 */
export const undescribedRoutes = (doc, routes) => {
  const paths = doc.paths ?? {};
  return routes
    .filter(({ method, path }) => {
      const item = paths[path];
      if (method === "ALL") return true;
      return !item || !item[method.toLowerCase()];
    })
    .map(({ method, path }) => `${method} ${path}`);
};

/** Why the checked-in file is stale, or null when it matches the fresh one. */
export const staleMessage = (checkedIn, fresh, fix) =>
  checkedIn === fresh
    ? null
    : `packages/api/openapi/v2.json is out of date. Run: ${fix}`;
