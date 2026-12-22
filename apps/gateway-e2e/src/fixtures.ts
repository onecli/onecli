import { getAppPermissionDefinition } from "@onecli/api/apps/app-permissions";
import { methodsOf } from "@onecli/api/apps/app-permissions/types";
import { catalogToolIds } from "@onecli/api/apps/app-permissions/validate";
import { cryptoService } from "@onecli/api/lib/crypto";
import type { Prisma, PrismaClient } from "@prisma/client";

import type { TestIds } from "./ids.js";
import { seedOldKey } from "./old-key.js";
import { connectionOwner, secretOwner } from "./owners.js";
import type { Level, Permissions } from "./permissions.js";
import {
  listOn,
  seedSession,
  seedStarter,
  seedVault,
  type Listed,
} from "./session.js";

/**
 * Prisma-typed fixtures for one test, written into that test's own database.
 *
 * Typed on purpose — every row goes through the generated client, so a renamed
 * or retyped schema column breaks `check-types` rather than surfacing as a
 * mystifying gateway failure at runtime. This mirrors
 * `packages/api/src/testing/gateway-enforce-seed.ts`.
 *
 * Note what is deliberately absent: nothing here accepts an org, workspace,
 * session or token id. Those come from the per-test nonce and are the suite's Redis
 * isolation mechanism (see `ids.ts`), so a test must not be able to pin one.
 */

/**
 * How a secret is injected. The gateway derives this from the secret's `type`
 * for the provider types (`anthropic`, `openai`); `generic` reads
 * `injectionConfig`, and exactly one of these shapes applies —
 * `headerName` wins if several are set (`secret_inject.rs`, the `generic` arm).
 */
export interface InjectionSpec {
  /** Header to inject, e.g. `x-test-key`. */
  readonly headerName?: string;
  /** e.g. `Bearer {value}`. Omit to inject the raw value. */
  readonly valueFormat?: string;
  /** Query parameter to inject. */
  readonly paramName?: string;
  readonly paramFormat?: string;
  /** Path template carrying `{value}`, e.g. `/bot{value}/sendMessage`. */
  readonly pathTemplate?: string;
  /** Regex + replacement rewrite of the request path. Both required. */
  readonly pathRegex?: string;
  readonly pathReplacement?: string;
}

/** A credential the gateway should inject on matching requests. */
export interface SecretSpec extends InjectionSpec {
  /** Host the credential is scoped to, e.g. `127.0.0.1`. */
  readonly hostPattern: string;
  /** Plaintext. Stored via the production local-AES encryptor (the enterprise
   * self-host backend); the spawned gateway decrypts it with the same key. */
  readonly value: string;
  /**
   * Omitted means `"*"` — every path. `/a/*` is boundary-aware (matches `/a`
   * and `/a/b`, not `/ax`); `/a*` is a bare prefix (matches `/ax` too).
   */
  readonly pathPattern?: string;
  /**
   * Defaults to `generic`, the one type whose host pattern passes through
   * verbatim so it can target a local stub. `anthropic` / `openai` derive
   * their injection from the type and ignore `injectionConfig`.
   */
  readonly type?: "generic" | "anthropic" | "openai";
  /**
   * `organization` stores the row against the org with a null workspace, the
   * shape `find_org_secrets_by_ids` reads. A session gets one only when it is
   * shared with its vault and on the session's list. Defaults to `workspace`.
   */
  readonly scope?: "workspace" | "organization";
  /** Display name. Defaults to the row id. Shown to the agent when two
   * custom secrets collide on one injection slot. */
  readonly name?: string;
  /**
   * May this secret go over plain http://? Defaults to TRUE here, not
   * the product's false: the suite's stubs are plain http on 127.0.0.1, and
   * every other test is about injection, not transport. cleartext.test.ts
   * sets it to false to prove the refusal.
   */
  readonly allowPlainHttp?: boolean;
}

/**
 * Only the target kinds the suite actually exercises.
 *
 * The `secretScope` ("all secrets at this level") form is deliberately absent:
 * an unused fixture path is an untested one, and it has its own
 * CHECK-constrained column layout. Add it back together with the test that
 * drives it.
 */
export interface RuleTargetSpec {
  /** Defaults to `network`. */
  readonly kind?: "network" | "secret" | "connection" | "app";
  /** `kind: "app"` — the provider whose connections the rule names. */
  readonly provider?: string;
  /** `kind: "app"`: with a scope, the target means "all of this vault's
   * connections of `provider` at that level", and the ids are resolved from
   * the database rather than named here. Without one it is a block/allow
   * app-permission target that injects nothing. */
  readonly connectionScope?: "workspace" | "organization";
  readonly hostPattern?: string;
  readonly pathPattern?: string;
  readonly method?: string;
  /** `kind: "secret"` — index into `WorldSpec.secrets`. */
  readonly secretIndex?: number;
  /** `kind: "connection"` — index into `WorldSpec.appConnections`; the rule
   * binds to that specific connection (per-connection decisions). */
  readonly connectionIndex?: number;
  /** `kind: "connection" | "app"` - catalog tool ids narrowing the target to
   * those tools' endpoint fan-out (the shape of a vault's permission rows). Empty
   * or omitted = the whole app. */
  readonly tools?: ReadonlyArray<string>;
}

/** A `body contains` condition. The matcher lowercases both sides. */
export interface ConditionSpec {
  readonly target: "body";
  readonly operator: "contains";
  readonly value: string;
}

/**
 * Which principals a rule binds.
 *
 * The asymmetry worth knowing: an empty identity set means "any principal" for
 * a DECISION, but never matches for INJECTION selection
 * (`apps/gateway/crates/policy-engine/src/inject_select.rs`).
 */
export type IdentitySpec =
  /** The vault's own access profile: every session of the vault. */
  | "vault"
  | "user"
  | "user-via-group"
  | "group"
  /** The profile of another vault: no session of this one. */
  | "other-vault";

export interface RuleSpec {
  readonly name: string;
  readonly action: "allow" | "block";
  readonly requireApproval?: boolean;
  readonly rateLimit?: number;
  readonly rateLimitWindow?: "minute" | "hour" | "day";
  readonly enabled?: boolean;
  /**
   * On a NON-default rule, empty or omitted targets match NOTHING — the rule
   * is inert (`evaluate.rs`). Only `isDefault` rules mean "any destination".
   */
  readonly targets?: ReadonlyArray<RuleTargetSpec>;
  /** `organization` rules apply across the org and form a hard floor. */
  readonly scope?: "workspace" | "organization";
  /** The gateway loads only `published`. `draft` must never be enforced. */
  readonly status?: "draft" | "published";
  /** The terminal per-level Default Rule. */
  readonly isDefault?: boolean;
  readonly source?: "custom" | "default" | "permission";
  /** Lower wins first-match within a scope. Defaults to declaration order. */
  readonly priority?: number;
  /** Only evaluated by the EE engine; the OSS stub carries but ignores them. */
  readonly conditions?: ReadonlyArray<ConditionSpec>;
  /**
   * An access limit ("Resources") on a CONNECTION target: which repositories
   * or folders the injected credential may reach. Stored in the same
   * `conditions` column as the behavioral list above and mutually exclusive
   * with it: an object is an access limit, an array is behavioral.
   *
   * An ORG rule's scope is a BOUNDARY (it binds even with no identities); a
   * workspace rule's is a SELECTION within it. An empty list reaches nothing.
   */
  readonly resources?:
    | { readonly repositories: ReadonlyArray<string> }
    | { readonly folders: ReadonlyArray<string> };
  readonly identities?: ReadonlyArray<IdentitySpec>;
}

/**
 * A connected OAuth app.
 *
 * The credentials are a real AES ciphertext but are never decrypted by the
 * tests that use this: they assert on resolution outcomes (ambiguity,
 * not-found) which are decided by grouping connections on `provider` and
 * `id`, before any credential is touched.
 */
export interface AppConnectionSpec {
  readonly provider: string;
  readonly label?: string;
  /**
   * `organization` stores the row against the org with a null workspace, the
   * organization's own shape. A session gets one only when it is shared with
   * its vault and on the session's list. Defaults to `workspace`.
   */
  readonly scope?: "workspace" | "organization";
  /**
   * The plaintext credential payload to encrypt and store. Defaults to a
   * bare OAuth shape; a host-gated provider (Salesforce, Snowflake, JFrog)
   * sets it to carry the bound host its `credential_host_field` names.
   */
  readonly credentials?: Readonly<Record<string, unknown>>;
  /**
   * Non-secret connection metadata, stored as-is — e.g. the `bound_host` the
   * API records for a host-gated provider, which the gateway echoes to an
   * agent that called one of the provider's generic hosts.
   */
  readonly metadata?: Prisma.InputJsonObject;
  /**
   * The provider refused the stored refresh token: the account is waiting on
   * a reconnect (`reauth_required_at` set), as the gateway marks it.
   */
  readonly reauthRequired?: boolean;
  /** As [`SecretSpec.allowPlainHttp`]: defaults to true in the suite. */
  readonly allowPlainHttp?: boolean;
}

export interface WorldSpec {
  readonly secrets?: ReadonlyArray<SecretSpec>;
  readonly appConnections?: ReadonlyArray<AppConnectionSpec>;
  readonly rules?: ReadonlyArray<RuleSpec>;
  /** Seed a user + `oc_` API key for the control-plane routes. */
  readonly withApiKey?: boolean;
  /**
   * Seed a user + `oc_org_` organization key — the released-SDK org-approvals
   * watcher's credential (scope "organization", no workspace of its own).
   */
  readonly withOrgApiKey?: boolean;
  /**
   * Which apps the organization's sessions may reach. `restricted` lets
   * through only the app providers the organization made available; with
   * none made available, that blocks all of them. Default `all`.
   */
  readonly reachableApps?: "all" | "restricted";
  /**
   * Let the vault's sessions use every seeded secret and app connection:
   * one `source:"permission"` PUBLISHED allow rule per service (identity: the
   * vault's profile; target: that service), the shape a vault's permissions
   * have, at tail-band priority (1000+, AFTER every spec rule, so spec rules
   * keep first-match precedence; a spec rule claiming priority ≥ 1000
   * throws).
   *
   * DELIBERATELY no hidden default: a permission is also an ALLOW in
   * decisions, so an implicit one would silently rewrite block/default
   * assertions. A world that wants injection must say so. Throws when there
   * is nothing to permit.
   *
   * A permission alone injects nothing: the session must also LIST the
   * service (`lists`, which defaults to everything seeded).
   */
  readonly permitAll?: boolean;
  /**
   * The first app connection's permissions, saved and published through the
   * API's own permission service once the rows above are written (see
   * `chooseTools`). The publish copies the vault's draft, so with this set
   * the world's rules are written as draft and published with it.
   */
  readonly connectionPermissions?: Permissions;
  /**
   * What the scenario's session lists. A service is injected only when the
   * vault's rules pick it AND the session lists it.
   *
   * - `"all"` (the default): every seeded secret and app connection.
   * - `"none"`: nothing, the state of a session nobody gave a service to.
   * - indices into `secrets` and `appConnections`: only those.
   */
  readonly lists?:
    | "all"
    | "none"
    | {
        readonly secrets?: ReadonlyArray<number>;
        readonly appConnections?: ReadonlyArray<number>;
      };
}

/**
 * A target row shaped for its kind.
 *
 * The `policy_rule_targets_kind_shape` CHECK requires every column belonging to
 * another kind to be NULL, so these cannot be merged into one object with
 * optional fields — a stray `hostPattern` on a `secret` target is rejected by
 * Postgres, not silently ignored.
 */
const targetRow = (
  id: string,
  target: RuleTargetSpec,
  secretIds: ReadonlyArray<string>,
  connectionIds: ReadonlyArray<string>,
): Prisma.PolicyRuleTargetCreateWithoutRuleInput => {
  const kind = target.kind ?? "network";
  const narrowing = {
    pathPattern: target.pathPattern ?? null,
    method: target.method ?? null,
  };
  // Each shape is validated here rather than left to Postgres. The CHECK does
  // reject all of these, but as an opaque constraint error naming neither the
  // rule nor the field — and the likeliest mistake, a network target narrowed
  // by path with no host, reads like a perfectly reasonable thing to write.
  if (kind === "secret") {
    const secretId = secretIds[target.secretIndex ?? -1];
    if (secretId === undefined) {
      throw new Error(
        `${id}: secretIndex ${String(target.secretIndex)} does not name a seeded secret (${String(secretIds.length)} seeded)`,
      );
    }
    return { id, kind, ...narrowing, secret: { connect: { id: secretId } } };
  }
  if (kind === "connection") {
    // Narrowing is the `appTools` axis (`tools`, the shape of a tool's permission row);
    // `method` narrows only a whole-app row (a split catch-all's
    // `GET,HEAD` / `!GET,HEAD`). The CHECK rejects host columns on a
    // connection row.
    const connectionId = connectionIds[target.connectionIndex ?? -1];
    if (connectionId === undefined) {
      throw new Error(
        `${id}: connectionIndex ${String(target.connectionIndex)} does not name a seeded connection (${String(connectionIds.length)} seeded)`,
      );
    }
    return {
      id,
      kind,
      appConnection: { connect: { id: connectionId } },
      ...(target.tools !== undefined && target.tools.length > 0
        ? { appTools: [...target.tools] }
        : {}),
      ...(target.method !== undefined ? { method: target.method } : {}),
    };
  }
  if (kind === "app") {
    if (target.provider === undefined) {
      throw new Error(`${id}: an app target needs a provider`);
    }
    // The CHECK rejects host/path/method columns on an app row.
    return {
      id,
      kind,
      appProvider: target.provider,
      appConnectionScope: target.connectionScope ?? null,
      ...(target.tools !== undefined && target.tools.length > 0
        ? { appTools: [...target.tools] }
        : {}),
    };
  }
  if (target.hostPattern === undefined) {
    throw new Error(`${id}: a network target needs hostPattern`);
  }
  return { id, kind, ...narrowing, hostPattern: target.hostPattern };
};

/** Exactly one principal column may be set (`policy_rule_identities_one_principal`). */
const identityRow = (
  id: string,
  principal: IdentitySpec,
  ids: TestIds,
): Prisma.PolicyRuleIdentityCreateWithoutRuleInput => {
  switch (principal) {
    // A rule for the vault's sessions names the vault's profile. No rule
    // names one session: what one session may use is its list.
    case "vault":
      return { id, profile: { connect: { id: ids.profile } } };
    // The RULE names the same user either way. Only how the person has the
    // vault differs (an access row of their own, or one of a group they
    // belong to).
    case "user":
    case "user-via-group":
      return { id, user: { connect: { id: ids.user } } };
    case "group":
      return { id, group: { connect: { id: ids.group } } };
    case "other-vault":
      return { id, profile: { connect: { id: ids.otherProfile } } };
  }
};

const injectionConfig = (spec: InjectionSpec): Prisma.InputJsonValue => {
  const config: Record<string, string> = {};
  if (spec.headerName !== undefined) config.headerName = spec.headerName;
  if (spec.valueFormat !== undefined) config.valueFormat = spec.valueFormat;
  if (spec.paramName !== undefined) config.paramName = spec.paramName;
  if (spec.paramFormat !== undefined) config.paramFormat = spec.paramFormat;
  if (spec.pathTemplate !== undefined) config.pathTemplate = spec.pathTemplate;
  if (spec.pathRegex !== undefined) config.pathRegex = spec.pathRegex;
  if (spec.pathReplacement !== undefined) {
    config.pathReplacement = spec.pathReplacement;
  }
  return config;
};

/** The 12-character id inside an `oc_agent_` token. */
const tokenIdOf = (token: string): string => {
  const id = token.split("_")[2];
  if (id === undefined) throw new Error("not an oc_agent_ token");
  return id;
};

/** Permission-band floor: `permitAll` rules seed at 1000+ so every spec rule
 * keeps first-match precedence; the seeder rejects spec priorities that
 * reach it. */
const PERMISSION_PRIORITY_BAND = 1000;

/** One `source:"permission"` published allow rule on the vault's profile for
 * one service: the shape of a vault's permission row at "allow". */
const createPermissionRule = async (
  prisma: PrismaClient,
  ids: TestIds,
  permission: {
    ruleId: string;
    name: string;
    priority: number;
    target:
      | { kind: "secret"; secretId: string }
      | { kind: "connection"; appConnectionId: string };
  },
): Promise<void> => {
  await prisma.policyRuleV2.create({
    data: {
      id: permission.ruleId,
      scope: "workspace",
      workspaceId: ids.vault,
      status: "published",
      generation: 1,
      enabled: true,
      isDefault: false,
      source: "permission",
      priority: permission.priority,
      name: permission.name,
      action: "allow",
      requireApproval: false,
      targets: {
        create: [
          permission.target.kind === "secret"
            ? {
                id: `${permission.ruleId}-t0`,
                kind: "secret",
                secret: { connect: { id: permission.target.secretId } },
              }
            : {
                id: `${permission.ruleId}-t0`,
                kind: "connection",
                appConnection: {
                  connect: { id: permission.target.appConnectionId },
                },
              },
        ],
      },
      identities: {
        create: [identityRow(`${permission.ruleId}-i0`, "vault", ids)],
      },
    },
  });
};

/**
 * Let the vault's sessions use one already-seeded secret, and put it on the
 * scenario's session's list: what adding a key to a vault and to a live
 * session writes. Pairs with `addSecret` for the connect-cache test: the
 * key, its permission and its place on the list land together behind the
 * stale cache, and a flush refreshes all three (the cached answer embeds the
 * rules AND the injections).
 */
export const permitSecret = async (
  prisma: PrismaClient,
  ids: TestIds,
  secretId = `${ids.vault}-sec-late`,
): Promise<void> => {
  await createPermissionRule(prisma, ids, {
    ruleId: `${ids.vault}-permit-late`,
    name: "permit-late",
    priority: PERMISSION_PRIORITY_BAND + 900,
    target: { kind: "secret", secretId },
  });
  await listOn(prisma, ids.org, ids.session, [{ secret: secretId }]);
};

/** A person's choice for a connected app, tool by tool. */
export interface ToolChoice {
  readonly allow?: ReadonlyArray<string>;
  readonly ask?: ReadonlyArray<string>;
  /** A request no tool describes, read only (`GET`, `HEAD`). */
  readonly otherReads: Level;
  /** A request no tool describes, any other method. */
  readonly otherWrites: Level;
}

const READ_METHODS = ["GET", "HEAD"];

const strictness = (level: Level): number =>
  level === "never" ? 2 : level === "ask" ? 1 : 0;

/**
 * A tool by tool choice on the world's first app connection, in the rows
 * the product writes for it: `allow` and `ask` tools at their level, every
 * other catalog tool at never, and the service's own level for what no
 * tool describes (`connectionPermissions`, saved through the API).
 *
 * The product has one level for what no tool describes. When reads and
 * writes differ, the service takes the looser one and a custom rule,
 * narrowed by method, takes the stricter. The gateway applies the stricter
 * of a custom rule and a service's level, so that rule also reaches every
 * tool on its side. A chosen tool it would tighten (an allowed write under
 * other writes asking) is refused here: the rows would not be the choice.
 */
export const chooseTools = (
  provider: string,
  { allow = [], ask = [], otherReads, otherWrites }: ToolChoice,
): Pick<WorldSpec, "connectionPermissions" | "rules"> => {
  const chosen = new Set([...allow, ...ask]);
  const tools = [
    ...allow.map((tool) => ({ tool, level: "allow" as const })),
    ...ask.map((tool) => ({ tool, level: "ask" as const })),
    ...catalogToolIds(provider)
      .filter((tool) => !chosen.has(tool))
      .map((tool) => ({ tool, level: "never" as const })),
  ];
  const readsStricter = strictness(otherReads) > strictness(otherWrites);
  const looser = readsStricter ? otherWrites : otherReads;
  const stricter = readsStricter ? otherReads : otherWrites;
  if (looser !== stricter) {
    const catalog = (
      getAppPermissionDefinition(provider)?.groups ?? []
    ).flatMap((group) => group.tools);
    const isRead = (method: string) => READ_METHODS.includes(method);
    /** Whether the stricter side's rule matches some call of the tool. */
    const onStricterSide = (id: string): boolean => {
      const tool = catalog.find((t) => t.id === id);
      const methods = tool === undefined ? [] : methodsOf(tool);
      // No method: the tool answers on any, so both sides reach it.
      if (methods.length === 0) return true;
      return readsStricter ? methods.some(isRead) : !methods.every(isRead);
    };
    const tightened = tools.filter(
      ({ tool, level }) =>
        strictness(level) < strictness(stricter) && onStricterSide(tool),
    );
    if (tightened.length > 0) {
      throw new Error(
        `chooseTools: the rule for other ${readsStricter ? "reads" : "writes"} at ${stricter} would also reach ${tightened.map((t) => t.tool).join(", ")}`,
      );
    }
  }
  return {
    connectionPermissions: { service: looser, tools },
    rules:
      looser === stricter
        ? []
        : [
            {
              name: readsStricter ? "Other reads" : "Other writes",
              action: stricter === "never" ? "block" : "allow",
              requireApproval: stricter === "ask",
              identities: ["vault"],
              targets: [
                {
                  kind: "connection",
                  connectionIndex: 0,
                  method: readsStricter ? "GET,HEAD" : "!GET,HEAD",
                },
              ],
            },
          ],
  };
};

/**
 * Write one secret row.
 *
 * Separate from `seedWorld` so a test can add a credential *after* the gateway
 * has already resolved and cached a connection — which is the only way to
 * observe the connect cache, and therefore the only way to prove invalidating
 * it actually does something.
 */
export const addSecret = async (
  prisma: PrismaClient,
  ids: TestIds,
  secret: SecretSpec,
  id = `${ids.vault}-sec-late`,
): Promise<void> => {
  const scope = secret.scope ?? "workspace";
  const type = secret.type ?? "generic";
  const config = injectionConfig(secret);
  if (type === "generic" && Object.keys(config).length === 0) {
    // A generic secret with no injection spec is fenced in but never injected,
    // so an assertion written against it can only ever pass. The provider types
    // derive their injection from the type and need no config.
    throw new Error(
      `${id}: a generic secret needs an injection spec (headerName / paramName / pathTemplate / pathRegex)`,
    );
  }
  await prisma.secret.create({
    data: {
      id,
      name: secret.name ?? id,
      type: secret.type ?? "generic",
      scope,
      // An org-scoped row must have a NULL workspace: `find_secrets_by_workspace`
      // does not filter on scope, so a workspace id would return it twice.
      workspaceId: scope === "workspace" ? ids.vault : null,
      organizationId: ids.org,
      valueSource: "inline",
      // The production encryptor, against the same AES key the gateway
      // decrypts with, for the row's own owner. This is what makes the
      // TS→Rust format and owner contract a real assertion rather than Rust
      // agreeing with itself.
      encryptedValue: await cryptoService.encrypt(
        secret.value,
        secretOwner(ids.org, id),
      ),
      hostPattern: secret.hostPattern,
      pathPattern: secret.pathPattern ?? null,
      injectionConfig: config,
      allowPlainHttp: secret.allowPlainHttp ?? true,
    },
  });
};

/** An access limit as Prisma JSON: copied into a plain, mutable object for
 * the same reason the behavioral conditions are spread. */
const resourceConditions = (
  resources: NonNullable<RuleSpec["resources"]>,
): Record<string, string[]> =>
  "repositories" in resources
    ? { repositories: [...resources.repositories] }
    : { folders: [...resources.folders] };

/** The two condition shapes share one column and cannot coexist. Caught here,
 * loudly, rather than silently preferring one — the same reason the target
 * shapes are validated above instead of being left to the CHECK. */
const assertOneConditionShape = (rule: RuleSpec): void => {
  if (rule.resources !== undefined && rule.conditions !== undefined) {
    throw new Error(
      `${rule.name}: a rule carries EITHER behavioral conditions OR an access limit, never both`,
    );
  }
};

export const seedWorld = async (
  prisma: PrismaClient,
  ids: TestIds,
  spec: WorldSpec = {},
): Promise<void> => {
  await prisma.organization.create({
    data: {
      id: ids.org,
      name: ids.org,
      slug: ids.org,
      // The column's own words.
      appAvailabilityMode:
        spec.reachableApps === "restricted" ? "restricted" : "open",
    },
  });
  await seedVault(prisma, ids.org, {
    vault: ids.vault,
    profile: ids.profile,
  });
  // The person who starts the scenario's session. The session itself is
  // written below, once the services it lists exist.
  await seedStarter(prisma, ids.org, ids.starter);

  const secretIds = (spec.secrets ?? []).map(
    (_, i) => `${ids.vault}-sec-${String(i)}`,
  );
  for (const [i, secret] of (spec.secrets ?? []).entries()) {
    await addSecret(prisma, ids, secret, secretIds[i]);
  }

  const connectionIds = (spec.appConnections ?? []).map(
    (_, i) => `${ids.vault}-conn-${String(i)}`,
  );
  for (const [i, connection] of (spec.appConnections ?? []).entries()) {
    const orgScoped = connection.scope === "organization";
    const connectionId = connectionIds[i] ?? `${ids.vault}-conn-${String(i)}`;
    await prisma.appConnection.create({
      data: {
        id: connectionId,
        scope: orgScoped ? "organization" : "workspace",
        // Org rows carry a NULL workspace id (see AppConnectionSpec.scope).
        workspaceId: orgScoped ? null : ids.vault,
        organizationId: ids.org,
        provider: connection.provider,
        label: connection.label ?? `${connection.provider}-${String(i)}`,
        status: "connected",
        allowPlainHttp: connection.allowPlainHttp ?? true,
        ...(connection.metadata ? { metadata: connection.metadata } : {}),
        ...(connection.reauthRequired === true
          ? { reauthRequiredAt: new Date() }
          : {}),
        credentials: await cryptoService.encrypt(
          JSON.stringify(
            connection.credentials ?? {
              access_token: `e2e-oauth-${String(i)}`,
            },
          ),
          connectionOwner(ids.org, connectionId),
        ),
      },
    });
  }

  // What the scenario's session lists: everything seeded unless the world
  // says otherwise. A listed service still needs a rule that picks it.
  const lists = spec.lists ?? "all";
  const listedIds = (
    all: ReadonlyArray<string>,
    picked?: ReadonlyArray<number>,
  ): string[] =>
    lists === "none"
      ? []
      : lists === "all"
        ? [...all]
        : (picked ?? []).map((index) => {
            const id = all[index];
            if (id === undefined) {
              throw new Error(
                `lists: index ${String(index)} names nothing seeded (${String(all.length)} seeded)`,
              );
            }
            return id;
          });
  const listed: Listed[] = [
    ...listedIds(
      secretIds,
      typeof lists === "object" ? lists.secrets : undefined,
    ).map((secret) => ({ secret })),
    ...listedIds(
      connectionIds,
      typeof lists === "object" ? lists.appConnections : undefined,
    ).map((connection) => ({ connection })),
  ];
  // The session's `oc_agent_` token, as the API stores it: its hash only.
  await seedSession(prisma, ids.org, {
    id: ids.session,
    vault: ids.vault,
    token: ids.sessionToken,
    tokenId: ids.sessionTokenId,
    startedBy: ids.starter,
    lists: listed,
  });

  // A rule bound to a `user` reaches the session only through the connect-time
  // principal-set resolution (`find_principal_set`): the user must be an
  // ACTIVE org member AND have the session's vault by an access row of their
  // own.
  const needsUser = (spec.rules ?? []).some((r) =>
    r.identities?.includes("user"),
  );
  // The inheritance twin: the SAME user, who has the vault only through a
  // group's access row (none of their own). The private
  // group CTE inherits them, the public direct-user twin does not.
  const needsUserViaGroup = (spec.rules ?? []).some((r) =>
    r.identities?.includes("user-via-group"),
  );
  if ((needsUser || needsUserViaGroup) && spec.withApiKey === true) {
    // Both blocks create the same `ids.user` row; combining them would die on
    // a unique constraint with a message naming neither block.
    throw new Error(
      "RuleSpec: a 'user'/'user-via-group' identity cannot combine with withApiKey — both seed ids.user.",
    );
  }
  // A rule bound to a `group` reaches the session through the CTE's
  // `direct_groups` arm: the group is org-scoped and has the session's
  // vault by an access row.
  const needsGroup = (spec.rules ?? []).some((r) =>
    r.identities?.includes("group"),
  );
  if (needsGroup && needsUserViaGroup) {
    throw new Error(
      "RuleSpec: 'group' and 'user-via-group' cannot combine — both seed ids.group.",
    );
  }
  if (needsUser && needsUserViaGroup) {
    throw new Error(
      "RuleSpec: 'user' and 'user-via-group' cannot combine: both seed ids.user with conflicting access rows.",
    );
  }
  if (needsUser) {
    const email = `${ids.nonce}@e2e.invalid`;
    await prisma.user.create({
      data: { id: ids.user, email, externalAuthId: ids.user },
    });
    await prisma.organizationMember.create({
      data: {
        organizationId: ids.org,
        userId: ids.user,
        userEmail: email,
        role: "member",
      },
    });
    await prisma.workspaceAccess.create({
      data: {
        id: `${ids.vault}-pa`,
        workspaceId: ids.vault,
        userId: ids.user,
      },
    });
  }

  if (needsUserViaGroup) {
    const email = `${ids.nonce}@e2e.invalid`;
    await prisma.user.create({
      data: { id: ids.user, email, externalAuthId: ids.user },
    });
    await prisma.organizationMember.create({
      data: {
        organizationId: ids.org,
        userId: ids.user,
        userEmail: email,
        role: "member",
      },
    });
    // Through the group: a group that has the vault, with the user as a
    // member, and deliberately NO access row of the user's own.
    await prisma.group.create({
      data: { id: ids.group, organizationId: ids.org, name: ids.group },
    });
    await prisma.groupMember.create({
      data: { groupId: ids.group, userId: ids.user },
    });
    await prisma.workspaceAccess.create({
      data: {
        id: `${ids.vault}-pa-group`,
        workspaceId: ids.vault,
        groupId: ids.group,
      },
    });
  }

  if (needsGroup) {
    await prisma.group.create({
      data: { id: ids.group, organizationId: ids.org, name: ids.group },
    });
    await prisma.workspaceAccess.create({
      data: {
        id: `${ids.vault}-pa-group`,
        workspaceId: ids.vault,
        groupId: ids.group,
      },
    });
  }

  const needsOtherVault = (spec.rules ?? []).some((r) =>
    r.identities?.includes("other-vault"),
  );
  if (needsOtherVault) {
    // Other rules means another vault, with a session of its own.
    await seedVault(prisma, ids.org, {
      vault: ids.otherVault,
      profile: ids.otherProfile,
    });
    await seedSession(prisma, ids.org, {
      id: ids.otherSession,
      vault: ids.otherVault,
      token: ids.otherSessionToken,
      tokenId: tokenIdOf(ids.otherSessionToken),
      startedBy: ids.starter,
    });
  }

  for (const [i, rule] of (spec.rules ?? []).entries()) {
    assertOneConditionShape(rule);
    const ruleId = `${ids.vault}-rule-${String(i)}`;
    const scope = rule.scope ?? "workspace";
    if ((rule.priority ?? i + 1) >= PERMISSION_PRIORITY_BAND) {
      throw new Error(
        `RuleSpec: priorities >= ${String(PERMISSION_PRIORITY_BAND)} are reserved for the permission band (permitAll)`,
      );
    }
    await prisma.policyRuleV2.create({
      data: {
        id: ruleId,
        scope,
        // `policy_rules_scope_shape` requires exactly one of these — an org
        // rule carries no workspace id and a workspace rule carries no org id.
        organizationId: scope === "organization" ? ids.org : null,
        workspaceId: scope === "organization" ? null : ids.vault,
        // The gateway loads only published rules at the highest generation.
        status:
          rule.status ??
          (spec.connectionPermissions === undefined ? "published" : "draft"),
        generation: 1,
        enabled: rule.enabled ?? true,
        isDefault: rule.isDefault ?? false,
        source: rule.source ?? (rule.isDefault === true ? "default" : "custom"),
        priority: rule.priority ?? i + 1,
        name: rule.name,
        action: rule.action,
        requireApproval: rule.requireApproval ?? false,
        rateLimit: rule.rateLimit ?? null,
        rateLimitWindow: rule.rateLimitWindow ?? null,
        // Spread into plain objects rather than asserted: a readonly array of
        // readonly records is not assignable to Prisma's JSON input type, but
        // a copy of it is — no cast needed.
        conditions:
          rule.resources !== undefined
            ? resourceConditions(rule.resources)
            : rule.conditions?.map((c) => ({ ...c })),
        targets:
          rule.targets !== undefined && rule.targets.length > 0
            ? {
                create: rule.targets.map((t, ti) =>
                  targetRow(
                    `${ruleId}-t${String(ti)}`,
                    t,
                    secretIds,
                    connectionIds,
                  ),
                ),
              }
            : undefined,
        identities:
          rule.identities !== undefined && rule.identities.length > 0
            ? {
                create: rule.identities.map((principal, pi) =>
                  identityRow(`${ruleId}-i${String(pi)}`, principal, ids),
                ),
              }
            : undefined,
      },
    });
  }

  if (spec.permitAll === true) {
    const permitted = [
      ...(spec.secrets ?? []).map((_, i) => ({ kind: "secret" as const, i })),
      ...(spec.appConnections ?? []).map((_, i) => ({
        kind: "connection" as const,
        i,
      })),
    ];
    if (permitted.length === 0) {
      throw new Error("permitAll: no secrets or app connections to permit");
    }
    for (const [seq, service] of permitted.entries()) {
      const targetId =
        service.kind === "secret"
          ? secretIds[service.i]
          : connectionIds[service.i];
      if (targetId === undefined) continue; // unreachable: same-length maps
      await createPermissionRule(prisma, ids, {
        ruleId: `${ids.vault}-permit-${service.kind === "secret" ? "s" : "c"}${String(service.i)}`,
        name: `permit-${service.kind === "secret" ? "sec" : "conn"}-${String(service.i)}`,
        priority: PERMISSION_PRIORITY_BAND + seq,
        target:
          service.kind === "secret"
            ? { kind: "secret", secretId: targetId }
            : { kind: "connection", appConnectionId: targetId },
      });
    }
  }

  if (spec.withApiKey === true || spec.withOrgApiKey === true) {
    const email = `${ids.nonce}@e2e.invalid`;
    await prisma.user.create({
      data: { id: ids.user, email, externalAuthId: ids.user },
    });
    // Cloud re-checks workspace access (and org-key admin role) on every
    // request, and an owner row is the simplest thing that satisfies both.
    await prisma.organizationMember.create({
      data: {
        organizationId: ids.org,
        userId: ids.user,
        userEmail: email,
        role: "owner",
      },
    });
    if (spec.withApiKey === true) {
      await seedOldKey(prisma, {
        id: `${ids.vault}-key`,
        key: ids.apiKey,
        userId: ids.user,
        organizationId: ids.org,
        workspaceId: ids.vault,
      });
    }
    if (spec.withOrgApiKey === true) {
      await seedOldKey(prisma, {
        id: `${ids.vault}-org-key`,
        key: ids.orgApiKey,
        userId: ids.user,
        organizationId: ids.org,
        workspaceId: null,
      });
    }
  }
};
