import { db, Prisma } from "@onecli/db";
import { getCrypto } from "../providers";
import { randomUUID } from "node:crypto";
import { ownerOrgId, scopedOwner } from "../lib/ciphertext-owners";
import {
  keyFenceOf,
  lockKeyInTx,
  versionConfigOf,
  writeVersionInTx,
} from "./service-version-service";
import {
  expireServiceRequestsInTx,
  type ClosedRequests,
} from "./access-request-expiry";
import { ServiceError } from "./errors";
import { allowLlmKeyOnKeylessVault } from "./llm-key-vault-allow";
import { isLlmProviderId } from "../llm/registry";
import type { TenantScope } from "./tenant-scope";
import { scopeWhere, scopeCreate, scopeOwnership } from "./tenant-scope";
import {
  detectAnthropicAuthMode,
  detectOpenaiAuthMode,
  isHeaderInjection,
  isParamInjection,
  isPathInjection,
  isPathRegexInjection,
  isPathSafeValue,
  isPathTemplateInjection,
  parseOpenaiAuthJson,
  parseOpenaiOAuthJson,
  type CreateSecretInput,
  type UpdateSecretInput,
} from "../validations/secret";

const normalizeOpenaiValue = (
  raw: string,
): { value: string; hostPattern: string } => {
  let value = raw;
  const authJson = parseOpenaiAuthJson(value);
  if (authJson?.mode === "api-key" && authJson.apiKey) {
    value = authJson.apiKey;
  }
  const hostPattern =
    detectOpenaiAuthMode(value) === "oauth" ? "chatgpt.com" : "api.openai.com";
  return { value, hostPattern };
};

// Provider names, not credential kinds: an `anthropic` secret is a Console
// API key OR a Claude subscription token (metadata.authMode tells which), the
// same way an `openai` secret is an API key or Codex OAuth.
const SECRET_TYPE_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  generic: "Custom",
};

/**
 * What a person sees of a stored value: the last 4 characters, and
 * only when the value has at least 16, so it shows at most a quarter of it.
 * Anything shorter is 8 dots, whatever its length, so the preview never
 * tells a short value's length either.
 */
export const buildPreview = (plaintext: string): string => {
  if (plaintext.length < 16) return "•".repeat(8);
  return `${"•".repeat(8)}${plaintext.slice(-4)}`;
};

const buildInjectionConfig = (
  config: CreateSecretInput["injectionConfig"],
): Prisma.InputJsonValue | typeof Prisma.JsonNull => {
  if (!config) return Prisma.JsonNull;
  if (isParamInjection(config)) {
    return {
      paramName: config.paramName.trim(),
      paramFormat: config.paramFormat?.trim() || "{value}",
    } as Prisma.InputJsonValue;
  }
  if (isHeaderInjection(config)) {
    return {
      headerName: config.headerName.trim(),
      valueFormat: config.valueFormat?.trim() || "{value}",
    } as Prisma.InputJsonValue;
  }
  if (isPathTemplateInjection(config)) {
    return {
      pathTemplate: config.pathTemplate.trim(),
    } as Prisma.InputJsonValue;
  }
  if (isPathRegexInjection(config)) {
    return {
      pathRegex: config.pathRegex.trim(),
      pathReplacement: config.pathReplacement.trim(),
    } as Prisma.InputJsonValue;
  }
  return Prisma.JsonNull;
};

// A path-injected secret is substituted into the URL path verbatim, so an inline
// value containing a path-structural char would reshape the request. 1Password
// values are resolved at request time and guarded by the gateway, so only inline
// values are checked here; the gateway's `is_path_safe` is the authoritative guard.
const assertPathValueSafe = (
  config: CreateSecretInput["injectionConfig"],
  valueSource: string | undefined,
  value: string | undefined,
): void => {
  if (
    isPathInjection(config) &&
    valueSource !== "onepassword" &&
    valueSource !== "keepersecurity" &&
    value &&
    !isPathSafeValue(value.trim())
  ) {
    throw new ServiceError(
      "BAD_REQUEST",
      "Secret value can't contain / ? # % whitespace or control characters when injected into the URL path",
    );
  }
};

const buildMetadata = (
  type: string,
  value: string,
): Prisma.InputJsonValue | typeof Prisma.JsonNull => {
  if (type === "anthropic") {
    return {
      authMode: detectAnthropicAuthMode(value) ?? "api-key",
    } as Prisma.InputJsonValue;
  }
  if (type === "openai") {
    const authMode = detectOpenaiAuthMode(value);
    const parsed = authMode === "oauth" ? parseOpenaiOAuthJson(value) : null;
    return {
      authMode,
      ...(parsed ? { accountId: parsed.tokens.account_id ?? null } : {}),
    } as Prisma.InputJsonValue;
  }
  return Prisma.JsonNull;
};

const buildOnePasswordMetadata = (
  type: string,
  opDisplay: CreateSecretInput["opDisplay"],
): Prisma.InputJsonValue | typeof Prisma.JsonNull => {
  const meta: Record<string, unknown> = {};
  // LLM keys resolved from 1Password are always API-key mode (no value to inspect, no OAuth).
  if (type === "anthropic" || type === "openai") meta.authMode = "api-key";
  if (opDisplay) meta.opDisplay = opDisplay;
  return Object.keys(meta).length > 0
    ? (meta as Prisma.InputJsonValue)
    : Prisma.JsonNull;
};

// Keeper has no display labels; LLM keys resolved from Keeper are API-key mode.
const buildKeeperSecurityMetadata = (
  type: string,
  display: CreateSecretInput["keepersecurityDisplay"],
): Prisma.InputJsonValue | typeof Prisma.JsonNull => {
  const meta: Record<string, unknown> = {};
  // LLM keys resolved from Keeper are always API-key mode, as with 1Password.
  if (type === "anthropic" || type === "openai") meta.authMode = "api-key";
  if (display) meta.keepersecurityDisplay = display;
  return Object.keys(meta).length > 0
    ? (meta as Prisma.InputJsonValue)
    : Prisma.JsonNull;
};

export type { CreateSecretInput, UpdateSecretInput };

/** How far back the key-health signal looks — old failures age out, and the
 * window bounds the per-host log scan. */
const LAST_ERROR_WINDOW_DAYS = 7;

/** Provider statuses that indict the key itself: auth (401/403), payment
 * (402), limits (429). Anything else is the request's problem, not the
 * key's. */
const KEY_PROBLEM_STATUSES = new Set([401, 402, 403, 429]);

/** The calls whose status speaks for the KEY: inference and the model list.
 * Agent runtimes also poll side endpoints with the same key (Claude Code
 * calls Anthropic's `/api/oauth/usage` at every boot), and providers refuse
 * those with 403/429 for perfectly good keys, so they must never brand one.
 * Path prefixes, so query strings and sub-paths (`/v1/messages/count_tokens`)
 * still count. `/backend-api/codex/` is the inference path of an OAuth-mode
 * OpenAI key (Codex signed in with ChatGPT, stored under `chatgpt.com`). */
const KEY_HEALTH_PATH_PREFIXES = [
  "/v1/messages",
  "/v1/models",
  "/v1/chat/completions",
  "/v1/responses",
  "/v1/completions",
  "/v1/embeddings",
  "/backend-api/codex/",
] as const;
const keyHealthPathWhere = {
  OR: KEY_HEALTH_PATH_PREFIXES.map((prefix) => ({
    path: { startsWith: prefix },
  })),
};

export const listSecrets = async (scope: TenantScope) => {
  const secrets = await db.secret.findMany({
    where: { ...scopeWhere(scope), deletedAt: null },
    select: {
      id: true,
      name: true,
      type: true,
      valueSource: true,
      opRef: true,
      keepersecurityRef: true,
      hostPattern: true,
      pathPattern: true,
      injectionConfig: true,
      metadata: true,
      scope: true,
      createdAt: true,
      updatedAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

  // The key's recent health, from the gateway's request log: for each LLM
  // key's host, the latest injected upstream call within the recency window.
  // Only statuses that indict the KEY itself brand it (auth, payment,
  // limits) — a plain 400 is the request's fault, not the key's. A failure
  // is only surfaced while it is the most recent word — one success
  // afterwards clears it, and silence ages out with the window (which also
  // bounds the [workspaceId, createdAt] index walk when a host has little
  // or no traffic). Workspace-scoped logs only, so an org-scoped key shows
  // health for THIS workspace's traffic.
  const workspaceId = scope.workspaceId;
  const healthWindowStart = new Date(
    Date.now() - LAST_ERROR_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );
  // Wildcard patterns can never match the equality lookup below — skip them
  // rather than issue a guaranteed-empty query per list call. LIKE
  // metacharacters are skipped too: Prisma's insensitive/startsWith filters
  // compile to ILIKE without escaping the value, so a stored `%`/`_` would
  // turn the member-editable hostPattern into a pattern match against other
  // hosts' rows. And the fan-out is capped: hostPattern is member-editable,
  // so distinct-host cardinality is member-controlled — canonical setups
  // have at most a few LLM hosts, and hosts past the cap simply show no
  // badge rather than amplifying the per-host window walk.
  const MAX_HEALTH_HOSTS = 20;
  const llmHosts = [
    ...new Set(
      secrets
        .filter((s) => s.type !== "generic")
        .map((s) => s.hostPattern)
        .filter((host) => Boolean(host) && !/[*%_\\]/.test(host)),
    ),
  ].slice(0, MAX_HEALTH_HOSTS);
  const lastErrorByHost = new Map<
    string,
    { status: number; at: Date } | null
  >();
  if (workspaceId && llmHosts.length > 0) {
    await Promise.all(
      llmHosts.map(async (host) => {
        // hostPattern is typically bare ("api.anthropic.com") while the log
        // stores the CONNECT authority verbatim — usually "host:443", but the
        // port varies and the case is whatever the client sent. Match any
        // port, case-insensitively.
        const hostWhere = {
          OR: [
            { host: { equals: host, mode: "insensitive" as const } },
            {
              host: { startsWith: `${host}:`, mode: "insensitive" as const },
            },
          ],
        };
        // Health is decoration on the list — a failed probe degrades to "no
        // badge" for its host, never to a failed GET /v1/secrets. Only calls
        // whose answer is about the key count (see KEY_HEALTH_PATH_PREFIXES).
        const latest = await db.requestLog
          .findFirst({
            where: {
              workspaceId,
              injectionCount: { gt: 0 },
              createdAt: { gte: healthWindowStart },
              AND: [hostWhere, keyHealthPathWhere],
            },
            orderBy: { createdAt: "desc" },
            select: { status: true, createdAt: true },
          })
          .catch(() => null);
        lastErrorByHost.set(
          host,
          latest && KEY_PROBLEM_STATUSES.has(latest.status)
            ? { status: latest.status, at: latest.createdAt }
            : null,
        );
      }),
    );
  }

  return secrets.map((s) => {
    // LLM keys only, per the published contract — a generic secret that
    // happens to share an LLM host must not inherit that traffic's badge.
    const hostError =
      s.type !== "generic"
        ? (lastErrorByHost.get(s.hostPattern) ?? null)
        : null;
    // Health is per HOST, so a failure logged before the key's last write
    // (creation, a new value, or any other edit) may belong to whatever key
    // served the host before: a fresh or rotated key starts clean instead of
    // inheriting its predecessor's "Key rejected". A real failure of THIS key
    // re-brands it on its next call.
    return {
      ...s,
      typeLabel: SECRET_TYPE_LABELS[s.type] ?? s.type,
      lastError: hostError && hostError.at >= s.updatedAt ? hostError : null,
    };
  });
};

/**
 * Allows a newly created vault LLM key on its vault when the vault reaches
 * no LLM key yet (`llm-key-vault-allow`), for both creation arms (inline
 * and 1Password). A custom key and an organization's key are never allowed
 * by themselves. Best-effort: the key is already created.
 */
const allowNewLlmKey = async (
  scope: TenantScope,
  secret: { id: string; type: string },
  userId: string | null,
): Promise<boolean> => {
  if (!scope.workspaceId || !isLlmProviderId(secret.type)) return false;
  const { allowed } = await allowLlmKeyOnKeylessVault(
    scope.workspaceId,
    secret.id,
    userId,
  );
  return allowed;
};

/**
 * Checks a new secret and builds its row: the name, host, injection config
 * and, for an inline value, its ciphertext. No write. `createSecret` and the
 * `/v2` service create (which writes the row and its permission in one
 * transaction) both build it here, so the two can never check differently.
 * `preview` is the masked form the `/v1` answer shows; it is never stored.
 */
export const buildSecretCreate = async (
  scope: Parameters<typeof scopeCreate>[0],
  input: CreateSecretInput,
): Promise<{
  data: Prisma.SecretUncheckedCreateInput;
  preview: string | null;
  /** The value as given, for its first version. Null for a 1Password
   *  reference. In memory only: never returned to a client. */
  plaintext: string | null;
}> => {
  const name = input.name.trim();
  if (!name || name.length > 255) {
    throw new ServiceError(
      "BAD_REQUEST",
      "Name must be between 1 and 255 characters",
    );
  }

  let hostPattern = input.hostPattern.trim();
  if (!hostPattern)
    throw new ServiceError("BAD_REQUEST", "Host pattern is required");

  if (input.type === "generic") {
    const config = input.injectionConfig;
    const hasHeader = isHeaderInjection(config) && config.headerName.trim();
    const hasParam = isParamInjection(config) && config.paramName.trim();
    const hasPath = isPathInjection(config);
    if (!hasHeader && !hasParam && !hasPath) {
      throw new ServiceError(
        "BAD_REQUEST",
        "Header name, parameter name, or URL path template is required for generic secrets",
      );
    }
    assertPathValueSafe(config, input.valueSource, input.value);
  }

  const pathPattern = input.pathPattern?.trim() || null;
  const injectionConfig =
    input.type === "generic"
      ? buildInjectionConfig(input.injectionConfig)
      : Prisma.JsonNull;

  // Default to "inline" so existing callers and API clients that omit
  // valueSource keep storing the value in Postgres exactly as before.
  const valueSource = input.valueSource ?? "inline";

  // ── Value resolved from 1Password at request time (nothing stored in PG) ──
  if (valueSource === "onepassword") {
    // 1Password connections are per-workspace: the gateway resolves op:// refs via
    // the requesting agent's workspace connection. An org-scoped secret
    // has no single workspace, so its value would silently fail to resolve —
    // reject it here instead of creating a secret that can never inject.
    if (!scope.workspaceId) {
      throw new ServiceError(
        "BAD_REQUEST",
        "1Password is only available for secrets in a vault",
      );
    }
    if (!input.opRef) {
      throw new ServiceError("BAD_REQUEST", "Select a 1Password field");
    }
    // LLM keys from 1Password are treated as plain API keys on their fixed host.
    if (input.type === "anthropic") hostPattern = "api.anthropic.com";
    if (input.type === "openai") hostPattern = "api.openai.com";

    return {
      data: {
        name,
        type: input.type,
        valueSource: "onepassword",
        encryptedValue: null,
        opRef: input.opRef,
        hostPattern,
        pathPattern,
        injectionConfig,
        metadata: buildOnePasswordMetadata(input.type, input.opDisplay),
        ...scopeCreate(scope),
      },
      preview: null,
      plaintext: null,
    };
  }

  // ── Value resolved from Keeper Secrets Manager at request time ──
  if (valueSource === "keepersecurity") {
    // Like 1Password, the Keeper connection is per-workspace.
    if (!scope.workspaceId) {
      throw new ServiceError(
        "BAD_REQUEST",
        "keepersecurity is only available for workspace-scoped secrets",
      );
    }
    if (!input.keepersecurityRef) {
      throw new ServiceError("BAD_REQUEST", "Enter a keepersecurity reference");
    }
    if (input.type === "anthropic") hostPattern = "api.anthropic.com";
    if (input.type === "openai") hostPattern = "api.openai.com";

    return {
      data: {
        name,
        type: input.type,
        valueSource: "keepersecurity",
        encryptedValue: null,
        keepersecurityRef: input.keepersecurityRef,
        hostPattern,
        pathPattern,
        injectionConfig,
        metadata: buildKeeperSecurityMetadata(
          input.type,
          input.keepersecurityDisplay,
        ),
        ...scopeCreate(scope),
      },
      preview: null,
      plaintext: null,
    };
  }

  // ── Inline value (encrypted at rest) ──
  let value = (input.value ?? "").trim();
  if (!value) throw new ServiceError("BAD_REQUEST", "Secret value is required");

  if (input.type === "openai") {
    const normalized = normalizeOpenaiValue(value);
    value = normalized.value;
    hostPattern = normalized.hostPattern;
  }

  // The id is made here so the value is sealed for its own row (one insert).
  // Every caller inserts `data` as it is, so the row keeps this id.
  const id = randomUUID();
  return {
    data: {
      id,
      name,
      type: input.type,
      valueSource: "inline",
      encryptedValue: await getCrypto().encrypt(
        value,
        await scopedOwner("secret", scope, id),
      ),
      hostPattern,
      pathPattern,
      injectionConfig,
      metadata: buildMetadata(input.type, value),
      ...scopeCreate(scope),
    },
    preview: buildPreview(value),
    plaintext: value,
  };
};

const createdSecretSelect = {
  id: true,
  name: true,
  type: true,
  valueSource: true,
  opRef: true,
  keepersecurityRef: true,
  hostPattern: true,
  pathPattern: true,
  createdAt: true,
} satisfies Prisma.SecretSelect;

export const createSecret = async (
  scope: TenantScope,
  input: CreateSecretInput,
  /** Who made it: recorded on the permission a new LLM key gets when it
   *  is allowed on a vault that had no LLM key. */
  userId: string | null = null,
) => {
  const { data, preview, plaintext } = await buildSecretCreate(scope, input);
  const organizationId = await ownerOrgId(scope);
  const secret = await db.$transaction(async (tx) => {
    const made = await tx.secret.create({
      data,
      select: createdSecretSelect,
    });
    await writeVersionInTx(
      tx,
      // Made in this transaction: nobody can have moved it yet.
      { secretId: made.id, organizationId, fence: null },
      plaintext,
      versionConfigOf(data),
      userId,
    );
    return made;
  });
  return {
    ...secret,
    ...(preview === null ? {} : { preview }),
    allowedOnVault: await allowNewLlmKey(scope, secret, userId),
  };
};

/**
 * Deletes a key. A vault (workspace) key is deleted softly: it leaves every
 * read at once and stays restorable until the daily job destroys it. An
 * organization key (a shared service, where the build has them) has no
 * restore, so it goes at once.
 */
export const deleteSecret = async (
  scope: TenantScope,
  secretId: string,
  /** Told how many waiting access requests the delete closed. Required: a caller that forgot it would audit 0. */
  closed: ClosedRequests,
) => {
  const where = { ...scopeOwnership(scope, secretId), deletedAt: null };
  const service = { table: "secret", id: secretId } as const;
  const closedInside = await db.$transaction(async (tx) => {
    let count = 0;
    // The access requests that wait for it close with it, in this
    // transaction: an organization's secret in every vault, a vault's in
    // that vault. Before the row goes, while they still name it.
    if (scope.organizationId) {
      count = await expireServiceRequestsInTx(
        tx,
        { organizationId: scope.organizationId, vaultId: null },
        service,
      );
    } else if (scope.workspaceId) {
      const vault = await tx.workspace.findUnique({
        where: { id: scope.workspaceId },
        select: { organizationId: true },
      });
      if (vault) {
        count = await expireServiceRequestsInTx(
          tx,
          { organizationId: vault.organizationId, vaultId: scope.workspaceId },
          service,
        );
      }
    }
    const gone = scope.organizationId
      ? await tx.secret.deleteMany({ where })
      : await tx.secret.updateMany({ where, data: { deletedAt: new Date() } });
    // Thrown inside, so a secret that is not there closes no request.
    if (gone.count === 0) {
      throw new ServiceError("NOT_FOUND", "Secret not found");
    }
    return count;
  });
  closed.count += closedInside;
};

/**
 * Whether an update sets a new value (an inline value, or a 1Password
 * reference): a rotation, audited as `rotate`, which moves `rotated_at`.
 */
export const isRotation = (input: UpdateSecretInput): boolean =>
  input.valueSource === "onepassword" || input.value !== undefined;

export const updateSecret = async (
  scope: TenantScope,
  secretId: string,
  input: UpdateSecretInput,
  opts: {
    /** Who set it, recorded on the version a new value writes. */
    userId?: string | null;
    /** The version the caller last read; a newer one answers 409. */
    ifVersion?: number;
    /**
     * Set by the sign-in refresh job only: the metadata and the sealed
     * refresh token that go with its new value, on the same statement.
     */
    refreshed?: {
      metadata: Prisma.InputJsonObject;
      refreshCiphertext: string;
    };
  } = {},
) => {
  const secret = await db.secret.findFirst({
    where: { ...scopeOwnership(scope, secretId), deletedAt: null },
    select: { id: true, type: true, organizationId: true, workspaceId: true },
  });

  if (!secret) throw new ServiceError("NOT_FOUND", "Secret not found");

  const data: Record<string, unknown> = {};
  /** Set when this update writes a value, so it writes a version too. */
  let newValue: { plaintext: string | null } | null = null;

  if (input.name !== undefined) {
    const name = input.name.trim();
    if (!name) throw new ServiceError("BAD_REQUEST", "Name is required");
    data.name = name;
  }

  if (input.valueSource === "onepassword") {
    // Switch to / update a value resolved from 1Password. Per-workspace only, as in
    // createSecret: the gateway resolves op:// refs via the agent's workspace
    // connection, so org scope has no connection to resolve through.
    if (!scope.workspaceId) {
      throw new ServiceError(
        "BAD_REQUEST",
        "1Password is only available for secrets in a vault",
      );
    }
    if (!input.opRef)
      throw new ServiceError("BAD_REQUEST", "Select a 1Password field");
    data.valueSource = "onepassword";
    data.encryptedValue = null;
    data.opRef = input.opRef;
    data.keepersecurityRef = null;
    data.rotatedAt = new Date();
    newValue = { plaintext: null };
    if (secret.type === "anthropic") data.hostPattern = "api.anthropic.com";
    if (secret.type === "openai") data.hostPattern = "api.openai.com";
    data.metadata = buildOnePasswordMetadata(secret.type, input.opDisplay);
  } else if (input.valueSource === "keepersecurity") {
    if (!scope.workspaceId) {
      throw new ServiceError(
        "BAD_REQUEST",
        "keepersecurity is only available for workspace-scoped secrets",
      );
    }
    if (!input.keepersecurityRef)
      throw new ServiceError("BAD_REQUEST", "Enter a keepersecurity reference");
    data.valueSource = "keepersecurity";
    data.encryptedValue = null;
    data.keepersecurityRef = input.keepersecurityRef;
    data.opRef = null;
    data.rotatedAt = new Date();
    newValue = { plaintext: null };
    if (secret.type === "anthropic") data.hostPattern = "api.anthropic.com";
    if (secret.type === "openai") data.hostPattern = "api.openai.com";
    data.metadata = buildKeeperSecurityMetadata(
      secret.type,
      input.keepersecurityDisplay,
    );
  } else if (input.value !== undefined) {
    let value = input.value.trim();
    if (!value)
      throw new ServiceError("BAD_REQUEST", "Secret value is required");

    if (secret.type === "openai") {
      const normalized = normalizeOpenaiValue(value);
      value = normalized.value;
      data.hostPattern = normalized.hostPattern;
    }

    data.valueSource = "inline";
    data.encryptedValue = await getCrypto().encrypt(
      value,
      await scopedOwner("secret", secret, secret.id),
    );
    data.opRef = null;
    data.keepersecurityRef = null;
    // A new value: the item was rotated now.
    data.rotatedAt = new Date();
    newValue = { plaintext: value };

    if (secret.type === "anthropic" || secret.type === "openai") {
      data.metadata = buildMetadata(secret.type, value);
    }
  }

  if (newValue) {
    // A sign-in's refresh token goes with the value it came with. Any other
    // new value (pasted, from 1Password) leaves nothing to refresh, so the
    // job never puts the old account's token back over it.
    data.refreshCiphertext = opts.refreshed?.refreshCiphertext ?? null;
    if (opts.refreshed) data.metadata = opts.refreshed.metadata;
  }

  if (input.hostPattern !== undefined) {
    const hostPattern = input.hostPattern.trim();
    if (!hostPattern)
      throw new ServiceError("BAD_REQUEST", "Host pattern is required");
    data.hostPattern = hostPattern;
  }

  if (input.pathPattern !== undefined) {
    data.pathPattern = input.pathPattern?.trim() || null;
  }

  if (input.injectionConfig !== undefined && secret.type === "generic") {
    data.injectionConfig = buildInjectionConfig(input.injectionConfig);
    assertPathValueSafe(input.injectionConfig, input.valueSource, input.value);
  }

  if (input.allowPlainHttp !== undefined) {
    data.allowPlainHttp = input.allowPlainHttp;
  }

  if (Object.keys(data).length === 0) {
    throw new ServiceError("BAD_REQUEST", "No fields to update");
  }

  // The read above ran outside the transaction. The lock checks again that
  // the key is still where `scope` says, so a key moved to another vault
  // since is not found, and this write never lands there.
  const fence = keyFenceOf(scope);
  await db.$transaction(async (tx) => {
    const current = await lockKeyInTx(tx, secretId, fence);
    if (current === null)
      throw new ServiceError("NOT_FOUND", "Secret not found");
    if (opts.ifVersion !== undefined && current !== opts.ifVersion) {
      throw new ServiceError(
        "CONFLICT",
        `This service changed since you loaded it (now version ${current}). Reload and try again.`,
      );
    }
    const after = await tx.secret.update({
      where: { id: secretId },
      data,
      select: {
        valueSource: true,
        opRef: true,
        keepersecurityRef: true,
        hostPattern: true,
        pathPattern: true,
        injectionConfig: true,
      },
    });
    if (newValue) {
      await writeVersionInTx(
        tx,
        { secretId, organizationId: await ownerOrgId(secret, tx), fence },
        newValue.plaintext,
        versionConfigOf(after),
        opts.userId ?? null,
      );
    }
  });
};
