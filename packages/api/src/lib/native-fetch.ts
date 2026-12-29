/**
 * The class to copy an incoming request with: the request's own.
 *
 * While a 1Password SDK call runs, `withPinnedUndici` swaps the global
 * fetch classes for undici's, and every other request the server handles in
 * that window sees them too. undici's `Request` doesn't accept the requests
 * the server receives (it stringifies them to "[object Request]" and fails
 * to parse the URL), so code that copies an incoming request must not take
 * `Request` from the globals. The request's own class is right in every
 * case: under `@hono/node-server` it is the adapter's `Request`, which also
 * knows how to unwrap the adapter's lazy request objects.
 */
export const requestClassOf = (request: Request): typeof Request =>
  request.constructor as typeof Request;

/** Node's own `Headers`, read once when the server starts (see above). */
export const NativeHeaders = globalThis.Headers;
