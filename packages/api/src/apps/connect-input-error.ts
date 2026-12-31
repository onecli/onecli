/**
 * What was submitted cannot be used, and the provider was not asked about
 * it: a wrong region, a port that is no number, a key of the wrong kind. An
 * app throws it from its own checks. A provider's refusal is any other error.
 */
export class ConnectInputError extends Error {
  override name = "ConnectInputError";
}
