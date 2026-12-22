import type { CiphertextOwner } from "./ciphertext-v2";

export type { CiphertextOwner };

/**
 * Seals and opens stored values. Every call names the owner of the cell
 * (`lib/ciphertext-owners.ts`). New values are written in v2 unless the
 * write format setting says otherwise (`lib/ciphertext-write-format.ts`).
 * A v2 value opens only for the owner it was sealed for.
 */
export interface CryptoService {
  encrypt: (plaintext: string, owner: CiphertextOwner) => Promise<string>;
  decrypt: (stored: string, owner: CiphertextOwner) => Promise<string>;
  /**
   * A start check, for a backend with configuration of its own to refuse.
   * Throws when the backend could not seal or open. No check: none needed.
   */
  assertReady?: () => void;
  /**
   * Whether this backend can seal a new value right now: it has a key to
   * seal with. Never throws and calls nothing outside the process. A
   * command that would rewrite stored values asks this before it reads a
   * row.
   */
  canSeal: () => boolean;
  /**
   * The id of the key new values are sealed under (`l` and 8 hex for a
   * local key, `k1`.. for an envelope key), or `null` with no key. Never
   * throws and calls nothing outside the process. A stored v2 value with
   * another id is under an older key.
   */
  currentKeyId?: () => string | null;
  /**
   * Whether this backend holds the key a stored v2 value with this id
   * names: the current key or an old one. Never throws and calls nothing
   * outside the process.
   */
  opensKeyId?: (keyId: string) => boolean;
  /**
   * The name of the setting that gives this backend its key, for a message
   * to an operator. A name only, never what the setting holds.
   */
  readonly keySetting: string;
}
