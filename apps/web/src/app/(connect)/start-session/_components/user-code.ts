/**
 * The code an agent shows its person: 8 letters and digits in two groups
 * of four ("KTRM-DQWX"). The link the agent shows may carry it
 * (`/start-session?code=`), to save the typing.
 */
const USER_CODE = /^[A-Z0-9]{4}-?[A-Z0-9]{4}$/;

/**
 * The code a link carries, as the field shows it, or "" when the address
 * has none or it is not shaped like a code. Anything else in the address
 * is dropped: only a code-shaped value is ever put in the field.
 */
export const codeFromLink = (raw: string | null): string => {
  const typed = (raw ?? "").trim().toUpperCase();
  if (!USER_CODE.test(typed)) return "";
  return typed.includes("-") ? typed : `${typed.slice(0, 4)}-${typed.slice(4)}`;
};
