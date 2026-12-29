/**
 * Node's own `Request` and `Headers`, read once when the server starts.
 *
 * While a 1Password SDK call runs, `withPinnedUndici` swaps the global
 * fetch classes for undici's, and every other request the server handles in
 * that window sees them too. undici's `Request` doesn't accept Node's as
 * input (it stringifies it to "[object Request]" and fails to parse the
 * URL), so code that copies an incoming request must use these instead of
 * the globals.
 */
export const NativeRequest = globalThis.Request;
export const NativeHeaders = globalThis.Headers;
