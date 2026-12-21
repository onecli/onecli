import { createHash, randomBytes } from "node:crypto";

/**
 * The short code a person compares or types: an agent shows it beside a
 * link, and the page behind the link shows it too. A sign-up has one.
 */

/** 20 letters: no vowels, so no words, and none that looks like another. */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_LENGTH = 8;

/** The largest byte value that maps onto the alphabet with no bias. */
const UNBIASED_BELOW = 256 - (256 % USER_CODE_ALPHABET.length);

/**
 * `code` with letters added from `bytes`, each drawn evenly, up to the
 * code's length. A byte that would favour some letters is skipped.
 */
const drawLetters = (code: string, bytes: Uint8Array): string => {
  let drawn = code;
  for (const byte of bytes) {
    if (drawn.length === USER_CODE_LENGTH) break;
    if (byte >= UNBIASED_BELOW) continue;
    drawn += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
  }
  return drawn;
};

/** A new code, each letter drawn evenly. */
export const makeUserCode = (): string => {
  let code = "";
  while (code.length < USER_CODE_LENGTH) {
    code = drawLetters(code, randomBytes(USER_CODE_LENGTH * 2));
  }
  return code;
};

/**
 * The code that belongs to `seed`: the same one every time, on every
 * server, with no key. For a seed that is itself a long secret (a claim
 * link's token), so the code can be shown to whoever holds the seed
 * without being stored, and tells nothing of the seed to whoever holds
 * only the code.
 */
export const userCodeFrom = (seed: string): string => {
  let code = "";
  for (let block = 0; code.length < USER_CODE_LENGTH; block += 1) {
    code = drawLetters(
      code,
      createHash("sha256")
        .update(`onecli/user-code:${String(block)}:${seed}`)
        .digest(),
    );
  }
  return code;
};

/** `KTRMDQWX` as people read it: `KTRM-DQWX`. */
export const formatUserCode = (code: string): string =>
  `${code.slice(0, 4)}-${code.slice(4)}`;

const CODE_SHAPE = new RegExp(
  `^[${USER_CODE_ALPHABET}]{${String(USER_CODE_LENGTH)}}$`,
);

/**
 * What a person typed, as the code it may be: upper case, with the dash
 * and any spaces taken out. `null` when it cannot be a code at all.
 */
export const normalizeUserCode = (typed: string): string | null => {
  const code = typed.toUpperCase().replace(/[\s-]/g, "");
  return CODE_SHAPE.test(code) ? code : null;
};
