import type { AuthContext } from "../types";

/**
 * What a person did on the way to a working vault, told to the build. Each
 * call says a thing that already happened: it is made after the write is
 * committed, never from inside a transaction. A call returns at once and
 * never throws, so it cannot slow or fail the request it is about.
 *
 * A plain holder: with no build answer nothing is recorded anywhere.
 */

/** What made a vault. */
export type VaultOrigin =
  /** The first sign-in, which gives a person their own organization. */
  | "signup"
  /** A signed-in person. */
  | "dashboard"
  /** A key or a device acting as its person. */
  | "api"
  /** A new organization, which starts with a vault. */
  | "organization"
  /** The claim of an agent sign-up that asked for a new vault. */
  | "claim";

/** Who made a vault: a signed-in person, or a key or device acting as one. */
export const vaultOriginOf = (
  caller: Pick<AuthContext, "permissions">,
): VaultOrigin => (caller.permissions === undefined ? "dashboard" : "api");

/** An app of the catalog or an LLM provider by its id, or a key's host. */
export type ConnectingService = { app: string } | { host: string };

export interface ServiceConnect {
  /** The person who connects (`users.id`). */
  userId: string;
  /** Null for a service of the organization: it is in no vault. */
  vaultId: string | null;
  service: ConnectingService;
}

/**
 * The error codes OAuth 2.0 and OpenID Connect define for an authorization
 * answer. A provider can send any text there, so only these are passed on.
 */
const CONSENT_ERROR_CODES = [
  "access_denied",
  "account_selection_required",
  "consent_required",
  "interaction_required",
  "invalid_request",
  "invalid_request_object",
  "invalid_request_uri",
  "invalid_scope",
  "login_required",
  "registration_not_supported",
  "request_not_supported",
  "request_uri_not_supported",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_response_type",
] as const;

type ConsentErrorCode = (typeof CONSENT_ERROR_CODES)[number] | "provider_error";

/** Where a connect stopped, and why. Fixed words only, never an error's text. */
export type ServiceConnectFailure =
  | { stage: "consent"; code: ConsentErrorCode }
  | {
      stage: "exchange";
      code: "exchange_failed" | "no_answer" | "not_configured";
    }
  | { stage: "verify"; code: "credential_rejected" | "no_answer" }
  | { stage: "save"; code: "save_failed" };

/** The failure an `error` a provider sent back stands for. */
export const consentFailure = (error: string): ServiceConnectFailure => ({
  stage: "consent",
  code: CONSENT_ERROR_CODES.find((code) => code === error) ?? "provider_error",
});

export interface ProductEvents {
  vaultCreated(vault: {
    userId: string;
    vaultId: string;
    origin: VaultOrigin;
  }): void;
  /**
   * A new service only, never one that was connected again. `at` is from
   * before it was saved: an agent can use a service the moment it is stored,
   * so a time taken later could come after its first call.
   */
  serviceConnected(connect: ServiceConnect, at: Date): void;
  /** A service that was there was connected again, and is stored. */
  serviceReconnected(connect: ServiceConnect): void;
  serviceConnectFailed(
    connect: ServiceConnect,
    failure: ServiceConnectFailure,
  ): void;
}

const recordNothing: ProductEvents = {
  vaultCreated: () => {},
  serviceConnected: () => {},
  serviceReconnected: () => {},
  serviceConnectFailed: () => {},
};

let current: ProductEvents = recordNothing;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initProductEvents = (hook: ProductEvents | null): void => {
  current = hook ?? recordNothing;
};

export const getProductEvents = (): ProductEvents => current;
