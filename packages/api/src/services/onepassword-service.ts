/**
 * 1Password SDK service — the only place that talks to 1Password.
 *
 * The gateway holds the (decrypted) Service-Account token and sends it with
 * each call, so this service is a stateless `token + op:// → value` function;
 * it never reads our database. SDK clients are cached by a hash of the token
 * to avoid re-initializing the WASM core on every request.
 */
import {
  createClient,
  RateLimitExceededError,
  type Client,
} from "@1password/sdk";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  Agent,
  fetch as undiciFetch,
  Headers as undiciHeaders,
  Request as undiciRequest,
  Response as undiciResponse,
} from "undici";

import { logger } from "../lib/logger";
import { ServiceError } from "./errors";

const INTEGRATION_NAME = "OneCLI";
const INTEGRATION_VERSION = "1.0.0";
/** Evict cached SDK clients idle longer than this. */
const CLIENT_IDLE_TTL_MS = 30 * 60 * 1000;

interface CachedClient {
  /** Shared by every call that arrives while the client is being made. */
  client: Promise<Client>;
  lastUsed: number;
}

const clients = new Map<string, CachedClient>();

const tokenKey = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

const errMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * What a failed SDK call answers the gateway: 429 when 1Password is
 * limiting the rate, so the gateway rests the source instead of reading a
 * refused token or a missing item; `message` otherwise.
 */
const sdkFailure = (err: unknown, message: string): ServiceError =>
  err instanceof RateLimitExceededError
    ? new ServiceError("RATE_LIMITED", "1Password is limiting requests.")
    : new ServiceError("BAD_REQUEST", message);

// Node's fetch (undici) puts the real failure in `err.cause`; the 1Password SDK
// hides it behind a vague "error sending request", so surface the cause for logs.
const errCause = (err: unknown): string | undefined => {
  const cause = (err as { cause?: unknown }).cause;
  if (cause == null) return undefined;
  if (cause instanceof Error) return cause.message;
  const code = (cause as { code?: string }).code;
  return code ?? String(cause);
};

// ── undici isolation ────────────────────────────────────────────────────────
// The 1Password SDK's WASM core makes HTTP through the global fetch/Request/
// Response/Headers and undici's global dispatcher. Prisma (@onecli/db) bundles
// its own copy of undici and installs *its* Agent as the global dispatcher, so
// the SDK's fetch would stream response bodies from a different undici instance
// than the one decoding them and fail with "request library compatibility issue:
// error sending request". We pin every SDK call onto one self-consistent undici
// (its fetch + Request/Response/Headers + a dedicated Agent passed per request,
// so the global dispatcher is never touched).
// See https://github.com/1Password/onepassword-sdk-js/issues/134.
//
// The SDK reads those four names off the global object, so they have to be
// global. They must not be global *for everyone*, though: undici's Request
// does not accept Node's built-in Request, so any other request the process
// handles while an SDK call is in flight would break. Instead the globals are
// replaced once by wrappers that pick undici's version only inside the async
// context of an SDK call, and the built-in version everywhere else.
const sdkAgent = new Agent();
const inSdkCall = new AsyncLocalStorage<true>();

const pinnedFetch = (
  input: Parameters<typeof undiciFetch>[0],
  init?: Parameters<typeof undiciFetch>[1],
) =>
  undiciFetch(input, {
    ...init,
    dispatcher: sdkAgent,
  });

/**
 * Replace a global property with an AsyncLocalStorage-scoped accessor that
 * returns `pinned` inside an SDK call and `native` everywhere else.
 */
const installScopedGlobal = <K extends keyof typeof globalThis>(
  key: K,
  pinned: unknown,
): void => {
  let native: unknown = globalThis[key];
  const desc = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {
    configurable: true,
    enumerable: desc?.enumerable ?? false,
    get: () => (inSdkCall.getStore() ? pinned : native),
    set: (value: unknown) => {
      native = value;
    },
  });
};

let globalsInstalled = false;

const ensureScopedGlobals = (): void => {
  if (globalsInstalled) return;
  globalsInstalled = true;
  installScopedGlobal("fetch", pinnedFetch);
  installScopedGlobal("Request", undiciRequest);
  installScopedGlobal("Response", undiciResponse);
  installScopedGlobal("Headers", undiciHeaders);
};

/** Run an SDK operation with the self-consistent undici pinned for it alone. */
const withPinnedUndici = <T>(fn: () => Promise<T>): Promise<T> => {
  ensureScopedGlobals();
  return inSdkCall.run(true, fn);
};

/**
 * The SDK client of `token`, made once however many calls arrive while it
 * is being made: making one signs in to 1Password, which counts against
 * the service account's limits. A failed sign-in is not kept.
 */
const getClient = (token: string): Promise<Client> => {
  const now = Date.now();
  const key = tokenKey(token);

  // Lazy idle-eviction (the set of active tokens is small).
  for (const [k, c] of clients) {
    if (now - c.lastUsed > CLIENT_IDLE_TTL_MS) clients.delete(k);
  }

  const cached = clients.get(key);
  if (cached) {
    cached.lastUsed = now;
    return cached.client;
  }

  const entry: CachedClient = {
    client: createClient({
      auth: token,
      integrationName: INTEGRATION_NAME,
      integrationVersion: INTEGRATION_VERSION,
    }).catch((err: unknown) => {
      if (clients.get(key) === entry) clients.delete(key);
      logger.warn(
        { err: errMessage(err), cause: errCause(err) },
        "1Password createClient failed",
      );
      throw sdkFailure(
        err,
        `invalid 1Password service account token: ${errMessage(err)}`,
      );
    }),
    lastUsed: now,
  };
  clients.set(key, entry);
  return entry.client;
};

/**
 * Validate a Service-Account token with a cheap connectivity check (vault list).
 * Used at pair time and for the gateway's `status` check. A rate limit says
 * nothing of the token, so its client is kept.
 */
export const validateToken = async (token: string): Promise<void> =>
  withPinnedUndici(async () => {
    const client = await getClient(token);
    try {
      await client.vaults.list();
    } catch (err) {
      if (!(err instanceof RateLimitExceededError)) {
        clients.delete(tokenKey(token));
      }
      logger.warn(
        { err: errMessage(err), cause: errCause(err) },
        "1Password token validation failed",
      );
      throw sdkFailure(
        err,
        `1Password token validation failed: ${errMessage(err)}`,
      );
    }
  });

/**
 * Resolve an `op://vault/item/field` reference to its secret value.
 *
 * A failed resolution is BAD_REQUEST, so the gateway treats the mapping as
 * stale and backs off via its negative cache, and a rate limit is 429, so
 * it rests the source. Transport failures (gateway → Node) are handled
 * gateway-side and drive the longer cooldown.
 */
export const resolveSecret = async (
  token: string,
  opRef: string,
): Promise<string> =>
  withPinnedUndici(async () => {
    const client = await getClient(token);
    try {
      return await client.secrets.resolve(opRef);
    } catch (err) {
      logger.warn(
        { opRef, err: errMessage(err), cause: errCause(err) },
        "1Password resolve failed",
      );
      throw sdkFailure(err, `cannot resolve ${opRef}: ${errMessage(err)}`);
    }
  });

// ── Picker (browse vaults → items → fields) ──────────────────────────────

export interface OpVault {
  id: string;
  title: string;
}

export interface OpItem {
  id: string;
  title: string;
  category: string;
}

export interface OpField {
  id: string;
  title: string;
  fieldType: string;
  sectionId?: string;
}

export interface OpItemFields {
  fields: OpField[];
  sections: { id: string; title: string }[];
}

/** List the vaults the service account can read. */
export const listVaults = async (token: string): Promise<OpVault[]> =>
  withPinnedUndici(async () => {
    const client = await getClient(token);
    try {
      const vaults = await client.vaults.list();
      return vaults.map((v) => ({ id: v.id, title: v.title }));
    } catch (err) {
      throw sdkFailure(err, `cannot list vaults: ${errMessage(err)}`);
    }
  });

/** List the items in a vault. */
export const listItems = async (
  token: string,
  vaultId: string,
): Promise<OpItem[]> =>
  withPinnedUndici(async () => {
    const client = await getClient(token);
    try {
      // Active items only — never surface archived items in the picker.
      const items = await client.items.list(vaultId, {
        type: "ByState",
        content: { active: true, archived: false },
      });
      return items.map((i) => ({
        id: i.id,
        title: i.title,
        category: String(i.category),
      }));
    } catch (err) {
      throw sdkFailure(err, `cannot list items: ${errMessage(err)}`);
    }
  });

/**
 * List an item's field labels — NOT values. The plaintext `field.value` the SDK
 * returns stays in this process; only id/title/type/section reach the caller.
 */
export const getItemFields = async (
  token: string,
  vaultId: string,
  itemId: string,
): Promise<OpItemFields> =>
  withPinnedUndici(async () => {
    const client = await getClient(token);
    try {
      const item = await client.items.get(vaultId, itemId);
      return {
        fields: item.fields.map((f) => ({
          id: f.id,
          title: f.title,
          fieldType: String(f.fieldType),
          sectionId: f.sectionId,
        })),
        sections: item.sections.map((s) => ({ id: s.id, title: s.title })),
      };
    } catch (err) {
      throw sdkFailure(err, `cannot read item: ${errMessage(err)}`);
    }
  });
