/** A short lowercase label for the kind of program that signs in (claude,
 *  boat). It never decides access. The CLI's `checkLabel` holds the same
 *  rule. */
export const KIND_LABEL_REGEX = /^[a-z0-9][a-z0-9._-]{0,31}$/;
