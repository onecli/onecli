/**
 * A migration file's statements, one per entry, comment lines dropped.
 *
 * Prisma's client sends one statement per call, so a proof that runs a
 * shipped migration again has to split the file first. A `DO` block stays
 * whole: a `;` between two dollar quotes ends nothing. Only the plain `$$`
 * quote is known. A file that uses a tagged one (`$body$`) or holds a `;`
 * inside a string needs more than this.
 *
 * Dependency-free on purpose, like the other helpers a pg proof imports
 * before its subject.
 */
export const migrationStatements = (sql: string): string[] => {
  const code = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const found: string[] = [];
  let current = "";
  let quoted = false;
  for (const piece of code.split(/(\$\$|;)/)) {
    if (piece === ";" && !quoted) {
      found.push(current.trim());
      current = "";
      continue;
    }
    if (piece === "$$") quoted = !quoted;
    current += piece;
  }
  found.push(current.trim());
  return found.filter((statement) => statement !== "");
};
