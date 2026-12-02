/**
 * Two letters for a person's avatar: the first letters of their name's
 * first two words, else two of one word, else two of the email's local
 * part, else "?". A name that is an email (the API sends the email when a
 * person has none) counts as the email.
 * "Dana Levi" is "DL", "dana" is "DA", "dl@x.io" is "DL".
 */
export const getInitials = (
  name: string | null,
  email: string | null,
): string => {
  const source = name?.trim() ? name : (email ?? "");
  const local = source.includes("@") ? (source.split("@")[0] ?? "") : source;
  const words = local.trim().split(/\s+/).filter(Boolean);
  const [first = "", second = ""] = words;
  const letters =
    words.length > 1
      ? `${[...first][0] ?? ""}${[...second][0] ?? ""}`
      : [...first].slice(0, 2).join("");
  return letters.toLocaleUpperCase() || "?";
};
