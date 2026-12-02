// The boundary doc's exclusion table, read as data. A row whose first cell
// holds backticked path globs names files the public mirror never receives.
// One reader for every tool that needs the table, so the boundary guard and
// the tooling that cuts a tree down to the mirror's files can never disagree
// on what a row means.

/** Files under an excluded glob that still sync: the publish/release pair is
 * authored here, byte-identical in both repos, and runs only in the mirror. */
export const SYNCED_CARVE_OUT = Object.freeze([
  ".github/workflows/publish.yml",
  ".github/workflows/release.yml",
]);

const literal = (s) => s.replace(/[.+?^$()[\]\\|]/g, "\\$&");

/** A glob from the table, as a matcher over repo-relative paths. `**` followed
 * by `/` spans zero or more whole folders, a trailing `**` spans the rest of
 * the path, `*` stays inside one segment, `{a,b}` is either alternative, and
 * every other character is literal. */
export const globToRegExp = (glob) => {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*" && glob[i + 2] === "/") {
      re += "(?:.*/)?";
      i += 2;
    } else if (ch === "*" && glob[i + 1] === "*") {
      re += ".*";
      i += 1;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "{") {
      const end = glob.indexOf("}", i);
      re += `(${glob
        .slice(i + 1, end)
        .split(",")
        .map(literal)
        .join("|")})`;
      i = end;
    } else re += literal(ch);
  }
  return new RegExp(`^${re}$`);
};

/** The first cell of every table row that names a path, split at `except`:
 * what comes before is excluded, what comes after is carved back out. The
 * root `package.json` row is field-level (the file itself syncs), so it is
 * skipped. */
const pathCells = (doc) =>
  [...doc.matchAll(/^\|([^|]*`[^|]*)\|/gm)]
    .map((m) => m[1])
    .filter((cell) => !cell.trim().startsWith("root "))
    .map((cell) => {
      const [excluded, carvedOut = ""] = cell.split(/\bexcept\b/);
      return { excluded, carvedOut };
    });

/** Backticked tokens that look like paths, not prose such as `name` or a
 * script like `generate:catalog`. */
const pathTokens = (text) =>
  [...text.matchAll(/`([^`\s]+)`/g)]
    .map((m) => m[1])
    .filter((g) => /[/*.]/.test(g) && !g.includes(":"));

/** Every path glob the table excludes. A row's first cell may list several
 * (e.g. `CLAUDE.md`, `.claude/**`). */
export const exclusionGlobs = (doc) =>
  pathCells(doc).flatMap(({ excluded }) => pathTokens(excluded));

/** The file names a row carves back out of its own globs (the publish and
 * release workflows), as the table writes them. */
export const exclusionCarveOuts = (doc) =>
  pathCells(doc).flatMap(({ carvedOut }) => pathTokens(carvedOut));

/** A predicate: does a repo-relative file reach the mirror under `globs`? */
export const isSyncedUnder = (globs) => {
  const excluded = globs.map(globToRegExp);
  return (file) =>
    SYNCED_CARVE_OUT.includes(file) || !excluded.some((re) => re.test(file));
};
