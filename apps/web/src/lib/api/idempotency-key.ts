/**
 * A fresh `Idempotency-Key` for one create (1 to 255 visible characters is
 * what the API takes). `crypto.randomUUID` exists only on https and
 * localhost, and a self-hosted dashboard may be served over plain http on a
 * local network, so that case builds the key from `getRandomValues`, which
 * every page has.
 */
export const newIdempotencyKey = (): string => {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};
