/**
 * Escapes text for an HTML body or a quoted attribute (either quote): the
 * five characters that can end a text run or an attribute value.
 */
export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
