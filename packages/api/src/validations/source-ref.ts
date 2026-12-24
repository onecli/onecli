import { z } from "zod";

/**
 * The secret managers a vault can connect as a source, and how a key
 * names one value inside each: its reference.
 *
 * A key whose value comes from a source stores the provider in
 * `value_source` and the reference in `source_ref`. The gateway reads the
 * value with the reference at request time, through the key's own vault,
 * and parses the reference again with the same rules
 * (`apps/gateway/crates/external-source`). Both sides are held to one file
 * of examples, `source_ref_vectors.json` in that crate.
 *
 * Plain `zod`: the dashboard builds references in its pickers and checks
 * them with these same rules.
 */

/** The providers, in the order a person is shown them. */
export const SOURCE_PROVIDER_IDS = [
  "onepassword",
  "bitwarden",
  "keepersecurity",
] as const;

export type SourceProvider = (typeof SOURCE_PROVIDER_IDS)[number];

/** The longest reference, in UTF-8 bytes. */
export const SOURCE_REF_MAX_BYTES = 1024;

/** The longest segment of a 1Password reference, in characters. */
const OP_SEGMENT_MAX_CHARS = 256;

/** Characters no segment may hold: controls, and what would end a path. */
// eslint-disable-next-line no-control-regex -- refusing them is the point
const OP_FORBIDDEN = /[\u0000-\u001f\u007f?#]/u;

/** An Agent Access item id. Bitwarden's are UUIDs, and the protocol keeps ids opaque. */
const BW_ITEM_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** The fields of a Bitwarden item a key can read. */
export const BITWARDEN_FIELDS = ["password", "username"] as const;

const isDotSegment = (segment: string): boolean =>
  segment === "." || segment === "..";

/** `op://vault/item/field` or `op://vault/item/section/field`, by name or id. */
const isOnePasswordRef = (ref: string): boolean => {
  if (!ref.startsWith("op://")) return false;
  const segments = ref.slice("op://".length).split("/");
  return (
    (segments.length === 3 || segments.length === 4) &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        [...segment].length <= OP_SEGMENT_MAX_CHARS &&
        !isDotSegment(segment) &&
        !OP_FORBIDDEN.test(segment),
    )
  );
};

/** `bw://<item id>/<password | username>`. */
const isBitwardenRef = (ref: string): boolean => {
  if (!ref.startsWith("bw://")) return false;
  const [item, field, ...rest] = ref.slice("bw://".length).split("/");
  return (
    rest.length === 0 &&
    item !== undefined &&
    BW_ITEM_ID.test(item) &&
    !isDotSegment(item) &&
    BITWARDEN_FIELDS.some((known) => known === field)
  );
};

/** A Keeper record uid. Keeper's are 22 characters of base64url. */
const KEEPER_UID = /^[A-Za-z0-9_-]{1,64}$/;

/** The parts of a Keeper record a key may read. */
const KEEPER_SELECTORS = ["field", "custom_field"] as const;

// eslint-disable-next-line no-control-regex -- refusing them is the point
const KEEPER_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f]/u;

/**
 * `keeper://<record uid>/<field | custom_field>/<field>`, KSM notation. The
 * field may hold an escaped `/` and `[i][key]` for one part of a field, so
 * it is not split further.
 */
const isKeeperRef = (ref: string): boolean => {
  if (!ref.startsWith("keeper://")) return false;
  const rest = ref.slice("keeper://".length);
  const uidEnd = rest.indexOf("/");
  if (uidEnd < 0) return false;
  const uid = rest.slice(0, uidEnd);
  const afterUid = rest.slice(uidEnd + 1);
  const selectorEnd = afterUid.indexOf("/");
  if (selectorEnd < 0) return false;
  const selector = afterUid.slice(0, selectorEnd);
  const field = afterUid.slice(selectorEnd + 1);
  return (
    KEEPER_UID.test(uid) &&
    KEEPER_SELECTORS.some((known) => known === selector) &&
    field.length > 0 &&
    !isDotSegment(field) &&
    !KEEPER_FORBIDDEN.test(field)
  );
};

const REF_RULES: Record<
  SourceProvider,
  { valid: (ref: string) => boolean; example: string }
> = {
  onepassword: { valid: isOnePasswordRef, example: "op://vault/item/field" },
  bitwarden: { valid: isBitwardenRef, example: "bw://item-id/password" },
  keepersecurity: {
    valid: isKeeperRef,
    example: "keeper://record-uid/field/password",
  },
};

export const isSourceProvider = (value: string): value is SourceProvider =>
  SOURCE_PROVIDER_IDS.some((id) => id === value);

/** Whether `ref` names a value in a source of `provider`. */
export const isValidSourceRef = (
  provider: SourceProvider,
  ref: string,
): boolean =>
  new TextEncoder().encode(ref).length <= SOURCE_REF_MAX_BYTES &&
  REF_RULES[provider].valid(ref);

/** The reference's shape, as an error message shows it. */
export const sourceRefExample = (provider: SourceProvider): string =>
  REF_RULES[provider].example;

/** The most names a key keeps of where its value is (vault, item, field). */
const LABEL_MAX_PARTS = 4;

/** The longest name a key keeps: a longer one is cut, ending in "…". */
const LABEL_PART_MAX = 200;

/** The longest name a write may send: the longest a source's entry has. */
const LABEL_PART_INPUT_MAX = 512;

/** A name as the key keeps it: trimmed, and cut to `LABEL_PART_MAX`. */
const keptName = (name: string): string => {
  const chars = Array.from(name.trim());
  return chars.length > LABEL_PART_MAX
    ? `${chars.slice(0, LABEL_PART_MAX - 1).join("")}…`
    : chars.join("");
};

/**
 * Where a key's value comes from, as a write gives it: a connected source
 * of the key's vault, the reference, and the names a person picked it by.
 * The names are for display only; the reference decides the value. So a
 * name is kept as the source gave it, cut to 200 characters, and an empty
 * one is left out: a long item name never blocks the write.
 */
export const sourceInputSchema = z
  .object({
    provider: z.enum(SOURCE_PROVIDER_IDS),
    ref: z.string().min(1),
    label: z
      .array(z.string().max(LABEL_PART_INPUT_MAX))
      .max(LABEL_MAX_PARTS)
      .transform((parts) => {
        const kept = parts.map(keptName).filter((name) => name !== "");
        return kept.length ? kept : undefined;
      })
      .optional(),
  })
  .strict()
  .superRefine((source, ctx) => {
    if (!isValidSourceRef(source.provider, source.ref)) {
      ctx.addIssue({
        code: "custom",
        path: ["ref"],
        params: { issue: "invalid_ref" },
        message: `Not a valid reference. It looks like ${sourceRefExample(source.provider)}.`,
      });
    }
  });

export type SourceInput = z.infer<typeof sourceInputSchema>;
