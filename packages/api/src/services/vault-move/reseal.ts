import type { CryptoService } from "../../lib/crypto-types";
import {
  ciphertextOwner,
  type CiphertextCell,
} from "../../lib/ciphertext-owners";

/**
 * The one place the data move encrypts: a copy of a stored value is
 * decrypted from its
 * source row and encrypted again for its own row, never written as the
 * source's ciphertext.
 *
 * `from` and `to` name the two rows, both in `organizationId` (the move
 * never crosses organizations). The source opens for `from` and the copy
 * is sealed for `to`, so a copy never carries its source's owner.
 *
 * Runs before the organization's transaction (crypto never inside it). The
 * plaintext lives only for the length of this call.
 */
export interface SealedRow extends CiphertextCell {
  table: "secrets" | "app_connections";
  column: "encrypted_value" | "credentials";
  id: string;
}

export interface Resealed {
  from: SealedRow;
  to: SealedRow;
  /** The source's ciphertext exactly as it was read. */
  readCiphertext: string;
  /** The copy's ciphertext, sealed for `to`. */
  sealed: string;
}

export const reseal = async (
  crypto: CryptoService,
  organizationId: string,
  stored: string,
  from: SealedRow,
  to: SealedRow,
): Promise<Resealed> => {
  const plain = await crypto.decrypt(
    stored,
    ciphertextOwner(from, organizationId, from.id),
  );
  const sealed = await crypto.encrypt(
    plain,
    ciphertextOwner(to, organizationId, to.id),
  );
  return { from, to, readCiphertext: stored, sealed };
};

/**
 * The retry check. Under the transaction's `FOR UPDATE`,
 * each source row's stored ciphertext must equal, byte for byte, what
 * `reseal` read. Returns the ids of the rows that changed, sorted. Any id
 * means the organization is retried once from the start, then skipped.
 */
export const changedSinceReseal = (
  resealed: readonly Resealed[],
  current: ReadonlyMap<string, string | null>,
): string[] =>
  resealed
    .filter((r) => {
      const now = current.get(r.from.id);
      return (
        now === undefined ||
        now === null ||
        !Buffer.from(now, "utf8").equals(Buffer.from(r.readCiphertext, "utf8"))
      );
    })
    .map((r) => r.from.id)
    .sort();
