/**
 * Escapes the three characters PostgreSQL's LIKE reads as syntax (`\`, `%`,
 * `_`), so text a person typed is matched as that text.
 *
 * Prisma's `contains`, `startsWith` and `endsWith` build a LIKE pattern
 * from their value and do not escape it: unescaped, a search for `%`
 * matches every row and `_` matches any one character. The backslash is
 * PostgreSQL's default escape character, and goes first so the ones added
 * for `%` and `_` are not doubled.
 */
export const escapeLike = (text: string): string =>
  text.replace(/[\\%_]/g, (char) => `\\${char}`);
