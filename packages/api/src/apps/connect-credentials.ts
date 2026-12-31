import {
  CONNECTED_WITH_METADATA_KEY,
  extractLabel,
} from "../lib/connection-display";
import { logger } from "../lib/logger";
import type { ServiceConnectFailure } from "../providers/hooks/product-events";
import { askGrant } from "./ask-grant";
import { ConnectInputError } from "./connect-input-error";
import { ensureOrgAwsExternalId } from "../services/aws-external-id-service";
import { ClientCredentialsExchangeError } from "./oauth/client-credentials";
import {
  isConnectFieldShown,
  type AppDefinition,
  type ConnectionMethod,
  type ServerField,
} from "./types";

/** Request body accepted by the direct-connect endpoints (workspace and org). */
export interface ConnectRequestBody {
  fields?: Record<string, string>;
  connectionId?: string;
  label?: string;
  method?: string;
  /** One more account of an app that is there already: a key with a taken
   *  name, or with none, is kept beside the first instead of replacing it. */
  another?: boolean;
}

/** Successful direct connect, with the resolved connection in either scope. */
export interface ConnectResponse {
  success: true;
  connectionId: string;
  /** Present only for a newly created connection, in either scope: the
   * dashboard takes it on from there (a vault's agent access, a shared
   * service's vaults). A reconnect or a re-added account never carries it. */
  connection?: { id: string; label: string | null };
}

/** What a rejected connect writes to the log: see `describeExchangeFailure`. */
type ExchangeFailureLog =
  | { status: number; error: string }
  | { errorName: string };

/**
 * What a rejected connect may write to the log. Only a token endpoint's own
 * answer (status + OAuth error fields, found anywhere in the `cause` chain)
 * is logged in full. Any other error is reduced to its name, because an
 * exchanger or a library (JSON.parse quotes its input) can echo part of a
 * submitted secret into the message.
 */
export const describeExchangeFailure = (e: unknown): ExchangeFailureLog => {
  for (let cur: unknown = e, depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof ClientCredentialsExchangeError) {
      return { status: cur.status, error: cur.message };
    }
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return { errorName: e instanceof Error ? e.name : typeof e };
};

/**
 * Whether the provider never judged the credentials: it could not be reached,
 * was too slow, or had an error of its own.
 */
const gaveNoAnswer = (e: unknown): boolean => {
  for (let cur: unknown = e, depth = 0; cur && depth < 5; depth++) {
    if (cur instanceof ClientCredentialsExchangeError) {
      return cur.status >= 500 || cur.status === 429;
    }
    if (!(cur instanceof Error)) return false;
    if (cur.name === "TimeoutError" || cur.name === "AbortError") return true;
    // What `fetch` throws when no answer came.
    if (cur instanceof TypeError && cur.message === "fetch failed") return true;
    cur = cur.cause;
  }
  return false;
};

/** Undefined when the app's own check refused the form: nobody was asked. */
const verifyFailure = (e: unknown): ServiceConnectFailure | undefined =>
  e instanceof ConnectInputError
    ? undefined
    : {
        stage: "verify",
        code: gaveNoAnswer(e) ? "no_answer" : "credential_rejected",
      };

/** A connection method that accepts direct credentials (not OAuth). */
export type DirectConnectionMethod = Extract<
  ConnectionMethod,
  { type: "api_key" | "credentials_import" }
>;

export type ResolvedConnectCredentials =
  | {
      ok: false;
      error: string;
      /** Set when the provider was asked about the credentials. Left out for
       *  a request that was refused before that. */
      failure?: ServiceConnectFailure;
    }
  | {
      ok: true;
      credentials: Record<string, unknown>;
      scopes?: string[];
      metadata?: Record<string, unknown>;
      activeMethod: DirectConnectionMethod;
      fields: Record<string, string>;
    };

/**
 * Resolve the values of an app's `serverFields` from the caller's authenticated
 * scope. Every source reads a fact about the CALLER'S OWN organization, so a
 * client cannot influence the result by what it submits.
 */
const resolveServerFields = async (
  serverFields: ServerField[],
  organizationId: string,
): Promise<Record<string, string>> => {
  const resolved: Record<string, string> = {};
  for (const field of serverFields) {
    switch (field.source) {
      case "orgAwsExternalId":
        resolved[field.name] = await ensureOrgAwsExternalId(organizationId);
        break;
      default: {
        // Exhaustiveness guard: a new source that lands here would otherwise
        // resolve to nothing and silently let the CLIENT'S value stand — the
        // exact failure this seam exists to prevent. Fail the connect instead.
        const unhandled: never = field.source;
        throw new Error(`Unhandled server field source: ${String(unhandled)}`);
      }
    }
  }
  return resolved;
};

/**
 * Resolve a direct-connect request body into stored credentials: pick the
 * connection method, validate the submitted fields, and exchange/shape them
 * into `{credentials, scopes, metadata}`. Shared by the workspace-scoped
 * (`POST /apps/:provider/connect`) and org-scoped
 * (`POST /org/apps/:provider/connect`) endpoints — every guard returns the
 * exact error string the workspace endpoint has always produced, so extraction
 * is behavior-preserving.
 *
 * `organizationId` is the CALLER'S org, from the auth context. It is what any
 * declared `serverFields` resolve against: those names are stripped from the
 * submitted fields and re-filled server-side, so a forged value in the request
 * body is discarded rather than trusted.
 */
export const resolveConnectCredentials = async (
  provider: string,
  appDef: AppDefinition,
  body: ConnectRequestBody | null,
  organizationId: string,
): Promise<ResolvedConnectCredentials> => {
  // Resolve which connection method to use. Apps with `additionalMethods`
  // (e.g. Attio: OAuth primary + API key alternate) pass `method` to select
  // one; otherwise the primary `connectionMethod` is used. An explicit but
  // unrecognized `method` is rejected rather than silently falling back.
  const requestedMethod = body?.method;
  const activeMethod = requestedMethod
    ? ((appDef.additionalMethods ?? []).find(
        (m) => m.type === requestedMethod,
      ) ??
      (appDef.connectionMethod.type === requestedMethod
        ? appDef.connectionMethod
        : undefined))
    : appDef.connectionMethod;

  if (!activeMethod) {
    return {
      ok: false,
      error: `Provider "${provider}" has no "${requestedMethod}" connection method`,
    };
  }

  if (activeMethod.type === "oauth") {
    return {
      ok: false,
      error: `Provider "${provider}" uses OAuth flow, not direct credentials`,
    };
  }

  if (!body?.fields) {
    return { ok: false, error: "Missing fields in request body" };
  }

  // Server-owned fields are resolved from the caller's org and MERGED OVER the
  // submitted ones, so whatever the client sent under those names never reaches
  // `exchangeCredentials` — the point of declaring them (see `ServerField`).
  // Resolved before validation, so a server-filled field satisfies a required
  // check the client cannot satisfy itself.
  const serverFields =
    activeMethod.type === "credentials_import"
      ? (activeMethod.serverFields ?? [])
      : [];
  const fields: Record<string, string> = {
    ...body.fields,
    ...(serverFields.length
      ? await resolveServerFields(serverFields, organizationId)
      : {}),
  };
  // A field shown only for another field's value (a CA certificate only when
  // the certificate is verified) is not stored when that value is not set,
  // so a stale one can't ride along unseen.
  for (const field of activeMethod.fields) {
    if (!isConnectFieldShown(field, fields)) delete fields[field.name];
  }

  let requiredFields: { name: string; label: string }[];
  if (
    activeMethod.type === "credentials_import" &&
    activeMethod.fields.some((f) => f.group)
  ) {
    requiredFields = activeMethod.fields.filter((f) => {
      if (!f.group) return true;
      if (fields.privateKey) return f.group === "service_account";
      return f.group === "authorized_user";
    });
  } else {
    requiredFields = activeMethod.fields.filter(
      (f) => !("optional" in f && f.optional),
    );
  }

  for (const field of requiredFields) {
    if (!fields[field.name]?.trim()) {
      return { ok: false, error: `${field.label} is required` };
    }
  }

  let credentials: Record<string, unknown>;
  let scopes: string[] | undefined;
  let metadata: Record<string, unknown> | undefined;

  if (activeMethod.type === "credentials_import") {
    // A provider rejecting the submitted credentials is a user error, not a
    // server fault: surface it as a 400 with the provider's reason, exactly
    // like the api_key branch's resolveMetadata failure below.
    let result: Awaited<ReturnType<typeof activeMethod.exchangeCredentials>>;
    try {
      result = await activeMethod.exchangeCredentials(fields);
    } catch (e) {
      // Never `fields` or a raw message: see describeExchangeFailure.
      logger.warn(
        { appId: appDef.id, ...describeExchangeFailure(e) },
        "Credential exchange rejected on connect",
      );
      return {
        ok: false,
        error:
          e instanceof Error
            ? e.message
            : "Could not validate the provided credentials",
        failure: verifyFailure(e),
      };
    }
    credentials = result.credentials;
    scopes = result.scopes;
    metadata = result.metadata;
  } else {
    const primaryField = activeMethod.fields[0];
    credentials = {
      // Trimmed: the required-field check above already tests `.trim()`, so a
      // key pasted with a trailing newline passes validation — and would then
      // be stored and injected VERBATIM, which upstreams reject (Stripe
      // answers 401 for `Bearer rk_… `). Surrounding whitespace is never
      // meaningful in a credential, and HTTP strips it around header values
      // anyway, so normalizing here turns a silently-dead connection into a
      // working one.
      access_token: fields[primaryField!.name]?.trim(),
      ...fields,
    };

    let grant: string[] | null = null;
    if (activeMethod.resolveConnect || activeMethod.resolveMetadata) {
      try {
        if (activeMethod.resolveConnect) {
          const found = await activeMethod.resolveConnect(fields);
          metadata = found.metadata ?? undefined;
          grant = found.grant;
        } else if (activeMethod.resolveMetadata) {
          metadata = (await activeMethod.resolveMetadata(fields)) ?? undefined;
        }
      } catch (e) {
        // Same shape and the same message-safety as the exchange branch above.
        logger.warn(
          { appId: appDef.id, ...describeExchangeFailure(e) },
          "Credential validation rejected on connect",
        );
        return {
          ok: false,
          error:
            e instanceof Error
              ? e.message
              : "Could not validate the provided credentials",
          failure: verifyFailure(e),
        };
      }
    }

    // A key that names no account (the provider has no identity call, or
    // the key may not read it) is named after its app, so its service reads
    // "Cloudflare", not "API Key". The name is also its duplicate key: a
    // second unnamed key of the app replaces the first, unless the person
    // adds one more (`another`). A labelled one stays apart.
    if (!extractLabel(metadata)) {
      metadata = { ...metadata, name: appDef.name };
    }

    // Where the provider can be asked what the key may do, the answer is
    // the connection's grant. No answer, or an app with no such question,
    // is an empty grant, which says nothing: one kept from what this key
    // replaces (another key, or a sign-in the form sits beside) would be
    // of that, and could hide a tool this key can use.
    // `resolveConnect` already gave the answer with whose key it is.
    if (activeMethod.grant && !activeMethod.resolveConnect)
      grant = await askGrant(activeMethod.grant.read, credentials);
    scopes = grant ?? [];
  }

  // Which form made it: an app can offer one beside its sign-in, so the app
  // alone does not say. Only beside other metadata: a connect that sends
  // none leaves a connection's metadata as it is (`reconnectConnection`).
  if (metadata) {
    metadata = {
      ...metadata,
      [CONNECTED_WITH_METADATA_KEY]: activeMethod.type,
    };
  }

  return { ok: true, credentials, scopes, metadata, activeMethod, fields };
};
