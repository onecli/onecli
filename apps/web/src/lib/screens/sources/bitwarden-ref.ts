import {
  BITWARDEN_FIELDS,
  isValidSourceRef,
} from "@onecli/api/validations/source-ref";

/**
 * The picker's side of a Bitwarden reference. The fields and the rules are
 * the API's (`source-ref`, plain `zod`, safe in the browser), so the picker
 * and the server cannot disagree.
 */
export { BITWARDEN_FIELDS };
export type BitwardenField = (typeof BITWARDEN_FIELDS)[number];

export const BITWARDEN_FIELD_NAMES: Record<BitwardenField, string> = {
  password: "Password",
  username: "Username",
};

export const isBitwardenField = (value: string): value is BitwardenField =>
  BITWARDEN_FIELDS.some((field) => field === value);

/** `bw://<item-id>/<field>`, the reference a key stores. */
export const bitwardenRef = (itemId: string, field: BitwardenField): string =>
  `bw://${itemId}/${field}`;

/** An item id as Bitwarden shows it, or null when it is not one: the id
 *  the API's reference rules accept. The API checks it again: this only
 *  spares the person a round trip. */
export const bitwardenItemId = (typed: string): string | null => {
  const id = typed.trim();
  return isValidSourceRef("bitwarden", bitwardenRef(id, "password"))
    ? id
    : null;
};
