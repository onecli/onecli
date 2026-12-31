import type { SecureContextOptions } from "node:tls";

/**
 * What one end of a TLS handshake is held to, in Node's own option names:
 * the key-exchange groups it offers or accepts (`ecdhCurve`, a
 * colon-separated list) and the newest protocol version it speaks.
 *
 * A peer held to a single group can only complete a handshake that used it,
 * which is how a test reads the key exchange of a hop off the wire.
 */
export type TlsLimits = Pick<SecureContextOptions, "ecdhCurve" | "maxVersion">;
