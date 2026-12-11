/**
 * An OpenAPI `pattern` is a bare regular expression: it has no place for a
 * flag. The generator writes a zod `.regex(/.../i)` as the text between the
 * first `/` and the end, so the flag stays behind as `.../i`, and the
 * pattern then asks for a literal `/i` that no real value has. A client that
 * checks the pattern refuses every good value.
 *
 * So no `/v2` regex may carry a flag: spell it out instead (`[a-zA-Z]` for
 * `/i`, `\x00-\x1F` for `\p{Cc}`). This lists the patterns that break it,
 * each by its JSON pointer, and the writer refuses a file with any. A slash
 * the regex itself holds is escaped (`\/`), so a pattern ending in one is
 * left alone.
 */
const FLAG_LEFT_BEHIND = /(?<!\\)\/[dgimsuvy]+$/;

export const flaggedPatterns = (doc: unknown): string[] => {
  const hits: string[] = [];
  const walk = (value: unknown, pointer: string) => {
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${pointer}/${i}`));
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, v] of Object.entries(value)) {
      const child = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      if (
        key === "pattern" &&
        typeof v === "string" &&
        FLAG_LEFT_BEHIND.test(v)
      ) {
        hits.push(`${child}: ${v}`);
      }
      walk(v, child);
    }
  };
  walk(doc, "");
  return hits;
};
