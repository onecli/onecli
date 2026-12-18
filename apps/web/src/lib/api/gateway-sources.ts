import { z } from "zod";
import { getGatewayApiUrl } from "@/lib/gateway-url";
import { getGatewayFetchOptions } from "@/lib/gateway-auth";

/**
 * A vault's password managers, on the gateway: is one paired, pair it,
 * unpair it. The gateway holds the pairing, so these calls go to it and
 * not to the API.
 *
 * Every call names its vault. The gateway acts on the vault the request
 * names and checks the caller may use it. A call that named none would
 * reach the caller's default vault on some servers, so the vault is never
 * optional here.
 *
 * Nothing the gateway says in words is kept. A failed call may answer with
 * a sentence that repeats part of what was sent, so a failure is reduced
 * to one of a few kinds and the sentence is dropped.
 */

export const SOURCE_PROVIDERS = [
  "bitwarden",
  "onepassword",
  "keepersecurity",
] as const;
export type SourceProvider = (typeof SOURCE_PROVIDERS)[number];

/** What is typed to pair each password manager. */
export type PairInput =
  | { provider: "bitwarden"; pairingCode: string }
  | { provider: "onepassword"; token: string }
  | { provider: "keepersecurity"; method: KeeperMethod; value: string };

/**
 * How a Keeper Secrets Manager application is connected, as Keeper names
 * them: its one-time access token, or its config as base64 or as JSON.
 * The person picks one, so the value is never guessed at.
 */
export const KEEPER_METHODS = ["one_time_token", "base64", "json"] as const;
export type KeeperMethod = (typeof KEEPER_METHODS)[number];

/** Whether `value` is one of the Keeper connection methods. */
export const isKeeperMethod = (value: string): value is KeeperMethod =>
  KEEPER_METHODS.some((m) => m === value);

/** Why a call to the gateway failed, as the screens word it. */
export type SourceFailure =
  | "rejected"
  | "malformed"
  | "not_yours"
  | "no_answer"
  | "unreachable"
  | "failed";

export class GatewaySourceError extends Error {
  readonly kind: SourceFailure;

  constructor(kind: SourceFailure) {
    super(`The password manager call failed: ${kind}`);
    this.name = "GatewaySourceError";
    this.kind = kind;
  }
}

/** What the gateway says of one password manager on one vault. */
export interface SourceStatus {
  /** A pairing is stored for this vault. */
  paired: boolean;
  /** The gateway reached the password manager with it. */
  reachable: boolean;
  /**
   * What the gateway reports beyond reachable, when it says: `no_records`
   * (reached, but nothing is shared with it), and the last reference an
   * agent request could not read. Never a value.
   */
  reason?: string;
  resolveError?: { ref: string; message: string };
}

const statusSchema = z.object({
  connected: z.boolean().optional(),
  status_data: z
    .object({
      last_error: z.string().nullable().optional(),
      // Extra detail: a shape this build does not know is dropped, not a
      // failed status.
      reason: z.string().nullable().optional().catch(undefined),
      resolve_error: z
        .object({ ref: z.string(), message: z.string() })
        .nullable()
        .optional()
        .catch(undefined),
    })
    .nullable()
    .optional(),
});

const refusalSchema = z.object({ error: z.string() });

const pathOf = (provider: SourceProvider, leaf: "status" | "pair"): string =>
  `${getGatewayApiUrl()}/v1/vault/${encodeURIComponent(provider)}/${leaf}`;

/**
 * The gateway's sentences, by how they start, and the kind each one is.
 * Only the start is read: the rest may repeat what was sent.
 */
const KNOWN_REFUSALS: readonly (readonly [string, SourceFailure])[] = [
  ["token validation failed", "rejected"],
  ["one-time token binding failed", "rejected"],
  ["config validation failed", "rejected"],
  ["PSK pairing failed", "rejected"],
  ["failed to connect remote client", "no_answer"],
  ["missing ", "malformed"],
  ["invalid PSK", "malformed"],
  ["invalid fingerprint", "malformed"],
  ["vault not found", "not_yours"],
];

const kindOf = async (resp: Response): Promise<SourceFailure> => {
  if (resp.status === 401 || resp.status === 403 || resp.status === 404) {
    return "not_yours";
  }
  const body: unknown = await resp.json().catch(() => null);
  const refusal = refusalSchema.safeParse(body);
  if (!refusal.success) return "failed";
  const known = KNOWN_REFUSALS.find(([start]) =>
    refusal.data.error.startsWith(start),
  );
  return known ? known[1] : "failed";
};

const send = async (
  vaultId: string,
  url: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: string },
): Promise<Response> => {
  // The options builder reads an empty vault as none given, and the gateway
  // would then answer for the person's default vault. Nothing is sent.
  if (vaultId.trim() === "") throw new Error("No vault to ask about.");
  let resp: Response;
  try {
    const { headers, credentials } = await getGatewayFetchOptions(vaultId);
    resp = await fetch(url, {
      method: init.method,
      headers: init.body
        ? { "Content-Type": "application/json", ...headers }
        : headers,
      credentials,
      body: init.body,
    });
  } catch {
    throw new GatewaySourceError("unreachable");
  }
  if (!resp.ok) throw new GatewaySourceError(await kindOf(resp));
  return resp;
};

/** Whether one password manager is paired with the vault, and reachable. */
export const status = async (
  vaultId: string,
  provider: SourceProvider,
): Promise<SourceStatus> => {
  const resp = await send(vaultId, pathOf(provider, "status"), {
    method: "GET",
  });
  const body: unknown = await resp.json().catch(() => null);
  const parsed = statusSchema.safeParse(body);
  if (!parsed.success) throw new GatewaySourceError("failed");
  const connected = parsed.data.connected === true;
  const data = parsed.data.status_data ?? null;
  return {
    paired: connected || data !== null,
    reachable: connected && !data?.last_error,
    ...(data?.reason ? { reason: data.reason } : {}),
    ...(data?.resolve_error ? { resolveError: data.resolve_error } : {}),
  };
};

const HEX_64 = /^[0-9a-fA-F]{64}$/;

/** The two halves of a Bitwarden pairing code, or nothing when it is not one. */
export const pairingCodeParts = (
  code: string,
): { psk: string; fingerprint: string } | null => {
  const [psk, fingerprint, ...rest] = code.trim().split("_");
  if (psk === undefined || fingerprint === undefined || rest.length > 0) {
    return null;
  }
  if (!HEX_64.test(psk) || !HEX_64.test(fingerprint)) return null;
  return { psk, fingerprint };
};

/**
 * The gateway's fields for a Keeper pairing, by the method picked. Only
 * an empty value is refused here: whether the token or config is valid is
 * for the gateway and the Keeper SDK to say.
 */
export const keeperPairFields = (
  method: KeeperMethod,
  typed: string,
): Record<string, string> | null => {
  const value = typed.trim();
  if (!value) return null;
  return method === "one_time_token"
    ? { one_time_token: value }
    : { ksm_config: value, ksm_config_format: method };
};

const pairBody = (input: PairInput): string | null => {
  if (input.provider === "keepersecurity") {
    const fields = keeperPairFields(input.method, input.value);
    return fields ? JSON.stringify(fields) : null;
  }
  if (input.provider === "onepassword") {
    const token = input.token.trim();
    return token ? JSON.stringify({ service_account_token: token }) : null;
  }
  const parts = pairingCodeParts(input.pairingCode);
  return parts
    ? JSON.stringify({
        psk_hex: parts.psk,
        fingerprint_hex: parts.fingerprint,
      })
    : null;
};

/**
 * Pairs a password manager with the vault. What was typed goes in the
 * request's body and nowhere else, and nothing of the answer is returned.
 */
export const pair = async (
  vaultId: string,
  input: PairInput,
): Promise<void> => {
  const body = pairBody(input);
  if (body === null) throw new GatewaySourceError("malformed");
  await send(vaultId, pathOf(input.provider, "pair"), { method: "POST", body });
};

/** Removes the vault's pairing with a password manager. */
export const unpair = async (
  vaultId: string,
  provider: SourceProvider,
): Promise<void> => {
  await send(vaultId, pathOf(provider, "pair"), { method: "DELETE" });
};
