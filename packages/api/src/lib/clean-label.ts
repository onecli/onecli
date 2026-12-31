/**
 * Words from outside as a name can hold them: a run of spaces, control or
 * format characters reads as one space, then it is cut to fit. Null when
 * nothing is left.
 *
 * For a name OneCLI did not write and shows to a person: a provider's word
 * for an account, the name a chat app gives itself. The format characters
 * are the invisible ones (direction overrides, zero-width characters),
 * each a way to make a name read as something it is not.
 */
export const cleanLabel = (text: string, maxLength: number): string | null => {
  const clean = text
    .replace(/[\s\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, maxLength)
    .trimEnd();
  return clean || null;
};
