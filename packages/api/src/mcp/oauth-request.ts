/**
 * What both sign-in endpoints ask of a request before they read it.
 */

/**
 * The first of `names` that was sent more than once. A parameter is sent
 * once (RFC 6749 §3.1 and §3.2): of two values, the one read here could
 * differ from the one another reader of the same request took.
 */
export const sentTwice = (
  params: URLSearchParams,
  names: readonly string[],
): string | undefined => names.find((name) => params.getAll(name).length > 1);
