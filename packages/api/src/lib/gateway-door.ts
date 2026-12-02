import { GATEWAY_INTERNAL_SECRET, getGatewayPrivateUrl } from "./env";

/**
 * The gateway's door for the api: the routes under `/internal/` that take
 * `GATEWAY_INTERNAL_SECRET` and no key, session or agent token. This is
 * the one place that says whether the api may use it, and with what.
 */

/**
 * The shortest `GATEWAY_INTERNAL_SECRET` the gateway's door accepts. The
 * gateway holds the same number (`INTERNAL_SECRET_MIN_LENGTH`, counted as
 * `String.length` counts). Every tool that makes the secret makes one of 44
 * characters or more, so only a value typed by hand falls under it.
 */
export const INTERNAL_SECRET_MIN_LENGTH = 32;

/** The header the secret travels in. The gateway reads the same name. */
export const INTERNAL_SECRET_HEADER = "x-gateway-secret";

/** The secret as the door takes it, or "" when it is not set or too short. */
const doorSecret = (): string => {
  const secret = GATEWAY_INTERNAL_SECRET.trim();
  return secret.length >= INTERNAL_SECRET_MIN_LENGTH ? secret : "";
};

export interface GatewayDoor {
  /** An address the secret may be sent to. Never the public origin. */
  readonly origin: string;
  readonly secret: string;
}

/**
 * The door, or `null` when it is not set up here: no address the secret
 * may go to, no secret, or a secret the gateway would refuse for being
 * under `INTERNAL_SECRET_MIN_LENGTH`.
 *
 * A caller must never follow a redirect from it (`redirect: "manual"`):
 * `fetch` would carry the secret's header to wherever the answer points.
 */
export const gatewayDoor = (): GatewayDoor | null => {
  const origin = getGatewayPrivateUrl();
  const secret = doorSecret();
  return origin && secret ? { origin, secret } : null;
};
