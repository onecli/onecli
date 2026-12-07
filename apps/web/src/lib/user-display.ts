/**
 * The words a person goes by: their name's, else their email's local part.
 * A name that is an email (the API sends the email when a person has none)
 * counts as the email.
 */
const nameWords = (
  name: string | null | undefined,
  email: string | null | undefined,
): string[] => {
  const source = name?.trim() ? name : (email ?? "");
  const local = source.includes("@") ? (source.split("@")[0] ?? "") : source;
  return local.trim().split(/\s+/).filter(Boolean);
};

/**
 * Two letters for a person's avatar: the first letters of their name's
 * first two words, else two of one word, else two of the email's local
 * part, else "?".
 * "Dana Levi" is "DL", "dana" is "DA", "dl@x.io" is "DL".
 */
export const getInitials = (
  name: string | null,
  email: string | null,
): string => {
  const words = nameWords(name, email);
  const [first = "", second = ""] = words;
  const letters =
    words.length > 1
      ? `${[...first][0] ?? ""}${[...second][0] ?? ""}`
      : [...first].slice(0, 2).join("");
  return letters.toLocaleUpperCase() || "?";
};

/**
 * A person's first name, for a sentence about them: the first word of
 * their name, else of their email's local part. Null when there is
 * neither. "Dana Levi" is "Dana", "sam@acme.example" is "sam".
 */
export const firstName = (
  name: string | null | undefined,
  email: string | null | undefined,
): string | null => nameWords(name, email)[0] ?? null;
