import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import type { AuthContext } from "../../providers/types";
import { ServiceError } from "../../services/errors";
import {
  createPolicyRule,
  deletePolicyRule,
  getPolicyRule,
  listPolicyRules,
  updatePolicyRule,
} from "../../services/policy-service";
import type {
  PolicyRuleDto,
  PolicyTargetDto,
} from "../../services/policy-service";
import {
  profileIdsOfVaults,
  vaultIdsOfRules,
} from "../../services/rule-vault-identities";
import {
  createPolicyRuleSchema,
  policyActionSchema,
  policyTargetSchema,
  updatePolicyRuleSchema,
} from "../../validations/policy";
import { ruleConditionSchema } from "../../validations/policy-rule";
import { v2Route } from "./route";
import { APPROVAL_PLAN_NOTE, errorJson, idParams } from "./errors";

/**
 * `/v2/org/rules`: the organization's rules, the ones that hold for every
 * vault in it. A change is enforced when the call returns.
 *
 * The organization is always the one of the caller's credential. The order
 * of the rules and the organization's default action are not changed here.
 */

/** The organization is named by the credential, never a vault in a header. */
const ORG_AUTH = { requireWorkspace: false } as const;

/** These rules bind every vault of the organization: not for every member. */
const ORG_RULE_ROLE = "admin";

const shared = {
  auth: "user",
  authOptions: ORG_AUTH,
  role: ORG_RULE_ROLE,
} as const;

/**
 * One body condition. The text to look for is `text` on `/v2`: no `/v2`
 * field is named like a stored value.
 */
const conditionSchema = z.object({
  target: z.enum(["body"]),
  operator: z.enum(["contains"]),
  text: z.string().min(1).max(1000),
  key: z.string().max(500).optional(),
});

/** What a body may send: body conditions only. */
const conditionsSchema = z.array(conditionSchema).max(10);

/**
 * What an answer may hold: body conditions, or the named lists a rule
 * made elsewhere narrows its target by. Those are read here, never
 * written.
 */
const narrowedSchema = z.record(z.string(), z.array(z.string()));
const conditionsAnswerSchema = z.union([
  z.array(conditionSchema),
  narrowedSchema,
]);

const windowSchema = z.enum(["minute", "hour", "day"]);

/**
 * Who a rule is for, as `/v2` writes it: a person, a group, or a vault of
 * the organization ("Chosen vaults"). Nothing is set for one agent,
 * so a new agent identity is refused here.
 */
const identityInSchema = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("user"), id: z.string().min(1) }),
    z.object({ type: z.literal("group"), id: z.string().min(1) }),
    z.object({
      type: z.literal("vault"),
      id: z.string().min(1).openapi({ description: "A vault's id." }),
    }),
  ])
  .openapi("OrgRuleIdentityWrite");

/**
 * Who a rule is for, as `/v2` answers it. An agent is answered only on an
 * older rule that named one: `/v2` never writes it.
 */
const identityOutSchema = z
  .object({
    type: z.enum(["user", "group", "vault"]),
    id: z.string(),
  })
  .openapi("OrgRuleIdentity");

type IdentityIn = z.infer<typeof identityInSchema>;

/**
 * The level an "every connection" or "every secret" target reaches, as
 * `/v2` names it: the organization's, or the vault's. The vault's level is
 * stored as "workspace", a word `/v2` never takes or answers.
 */
const levelSchema = z.enum(["organization", "vault"]).openapi({
  description:
    "The level the target reaches: the organization's services, or the vault's.",
});
type Level = z.infer<typeof levelSchema>;
type StoredLevel = "organization" | "workspace";

const storedLevel = (level: Level): StoredLevel =>
  level === "vault" ? "workspace" : level;

const wireLevel = (stored: StoredLevel | null): Level | null =>
  stored === "workspace" ? "vault" : stored;

/** A target as `/v2` takes it: the stored shape, with `/v2`'s level words. */
const [appTarget, connectionTarget, secretTarget, networkTarget] =
  policyTargetSchema.options;
const targetInSchema = z.discriminatedUnion("kind", [
  appTarget.extend({ connectionScope: levelSchema.optional() }),
  connectionTarget,
  secretTarget.extend({ secretScope: levelSchema.optional() }),
  networkTarget,
]);
type TargetIn = z.infer<typeof targetInSchema>;

/** The body's targets as the service takes them, levels in stored words. */
const targetsIn = (sent: TargetIn[] | undefined) =>
  sent?.map((target) => {
    if (target.kind === "app" && target.connectionScope !== undefined) {
      return {
        ...target,
        connectionScope: storedLevel(target.connectionScope),
      };
    }
    if (target.kind === "secret" && target.secretScope !== undefined) {
      return { ...target, secretScope: storedLevel(target.secretScope) };
    }
    return target;
  });

/** A stored target as `/v2` answers it, levels in `/v2`'s words. */
const targetOut = (target: PolicyTargetDto) => {
  if (target.kind === "app") {
    return { ...target, connectionScope: wireLevel(target.connectionScope) };
  }
  if (target.kind === "secret") {
    return { ...target, secretScope: wireLevel(target.secretScope) };
  }
  return target;
};

const ruleFields = {
  name: z.string().trim().min(1).max(255),
  enabled: z.boolean().optional(),
  requireApproval: z
    .boolean()
    .optional()
    .openapi({
      description: `true, with action allow: a person approves each matching request first. ${APPROVAL_PLAN_NOTE}`,
    }),
  identities: z.array(identityInSchema).max(100).optional().openapi({
    description:
      "Who the rule is for: people, groups or vaults of the organization. Left out or empty: every vault.",
  }),
  targets: z.array(targetInSchema).max(100).optional().openapi({
    description: "What the rule is about. A rule needs at least one.",
  }),
};

export const createOrgRuleBodySchema = z
  .object({
    ...ruleFields,
    description: z.string().max(1000).optional(),
    action: policyActionSchema,
    rateLimit: z.number().int().min(1).max(1_000_000).optional(),
    rateLimitWindow: windowSchema.optional(),
    conditions: conditionsSchema.optional(),
  })
  .openapi("OrgRuleCreate");

export const updateOrgRuleBodySchema = z
  .object({
    ...ruleFields,
    name: ruleFields.name.optional(),
    description: z.string().max(1000).nullable().optional(),
    action: policyActionSchema.optional(),
    rateLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
    rateLimitWindow: windowSchema.nullable().optional(),
    conditions: conditionsSchema.nullable().optional(),
  })
  .openapi("OrgRuleUpdate");

const targetAnswerSchema = z.union([
  z.object({
    kind: z.literal("app"),
    provider: z.string(),
    tools: z.array(z.string()),
    connectionScope: levelSchema.nullable(),
  }),
  z.object({
    kind: z.literal("connection"),
    connectionId: z.string(),
    tools: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("secret"),
    secretId: z.string().nullable(),
    secretScope: levelSchema.nullable(),
  }),
  z.object({
    kind: z.literal("network"),
    hostPattern: z.string(),
    pathPattern: z.string().nullable(),
    method: z.string().nullable(),
  }),
]);

export const orgRuleSchema = z
  .object({
    id: z.string(),
    priority: z.number().int().openapi({
      description: "The rule's place in the order. The lowest is read first.",
    }),
    enabled: z.boolean(),
    source: z.string().openapi({
      description: "Where the rule came from. A rule made here is custom.",
    }),
    name: z.string(),
    description: z.string().nullable(),
    action: z.string(),
    rateLimit: z.number().int().nullable(),
    rateLimitWindow: z.string().nullable(),
    requireApproval: z.boolean(),
    conditions: conditionsAnswerSchema.nullable(),
    identities: z.array(identityOutSchema),
    targets: z.array(targetAnswerSchema),
    createdAt: z.string(),
  })
  .openapi("OrgRule");

export const orgRuleListSchema = z.object({
  data: z.array(orgRuleSchema),
  nextCursor: z.null().openapi({
    description: "Always null: an organization's rules come in one page.",
  }),
});

type Conditions = z.infer<typeof conditionsSchema>;
type ConditionsAnswer = z.infer<typeof conditionsAnswerSchema>;

/** The stored conditions as `/v2` answers them. A shape it does not know fails. */
const conditionsOut = (
  stored: PolicyRuleDto["conditions"],
): ConditionsAnswer | null => {
  if (stored === null) return null;
  if (Array.isArray(stored)) {
    return stored.map((one) => {
      const { value, ...rest } = ruleConditionSchema.parse(one);
      return { ...rest, text: value };
    });
  }
  return narrowedSchema.parse(stored);
};

/**
 * Field by field: nothing the service adds later reaches the answer unseen.
 * The vaults a rule names are read beside it (`vaults`), sorted by id,
 * after the people and groups.
 */
const toWire = (rule: PolicyRuleDto, vaults: string[] = []) => ({
  id: rule.id,
  priority: rule.priority,
  enabled: rule.enabled,
  source: rule.source,
  name: rule.name,
  description: rule.description,
  action: rule.action,
  rateLimit: rule.rateLimit,
  rateLimitWindow: rule.rateLimitWindow,
  requireApproval: rule.requireApproval,
  conditions: conditionsOut(rule.conditions),
  identities: [
    ...rule.identities,
    ...vaults.map((id) => ({ type: "vault" as const, id })),
  ],
  targets: rule.targets.map(targetOut),
  createdAt: rule.createdAt.toISOString(),
});

/** Rules with the vaults each names, read in one query. */
const withVaults = async (organizationId: string, rules: PolicyRuleDto[]) => {
  const vaults = await vaultIdsOfRules(
    organizationId,
    rules.map((r) => r.id),
  );
  return rules.map((rule) => toWire(rule, vaults.get(rule.id)));
};

/**
 * The body's identities as the service takes them: people and groups as
 * they are, vaults by their profile, resolved inside the organization.
 */
const identitiesIn = async (
  auth: { organizationId: string; userId: string },
  sent: IdentityIn[] | undefined,
) => {
  if (sent === undefined)
    return { identities: undefined, profileIds: undefined };
  const vaultIds: string[] = [];
  const identities: { type: "user" | "group"; id: string }[] = [];
  for (const one of sent) {
    if (one.type === "vault") vaultIds.push(one.id);
    else identities.push(one);
  }
  return {
    identities,
    profileIds: await profileIdsOfVaults(auth.organizationId, vaultIds),
  };
};

/** The body's conditions as the service takes them. */
const conditionsIn = (sent: Conditions | null | undefined) => {
  if (sent === null || sent === undefined) return sent;
  return sent.map(({ text, ...rest }) => ({ ...rest, value: text }));
};

/**
 * The body through the same checks every other rule write goes through:
 * what they refuse, this refuses.
 */
const checked = <S extends z.ZodType>(schema: S, body: unknown): z.infer<S> => {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ServiceError(
      "UNPROCESSABLE",
      result.error.issues[0]?.message ?? "This rule cannot be saved.",
    );
  }
  return result.data;
};

const scopeOf = (auth: AuthContext) => ({
  organizationId: auth.organizationId,
});

const auditBase = (auth: AuthContext) => ({
  organizationId: auth.organizationId,
  userId: auth.userId,
  userEmail: auth.userEmail,
  resource: AUDIT_RESOURCES.POLICY,
  source: AUDIT_SOURCE.API,
});

export const listOrgRulesRoute = v2Route({
  method: "get",
  path: "/org/rules",
  ...shared,
  summary: "List the organization's rules",
  description:
    "The rules that hold for every vault of the organization. An organization's rules are answered whole, in priority order.",
  responses: {
    200: {
      description: "The rules, first read first.",
      content: { "application/json": { schema: orgRuleListSchema } },
    },
  },
});

/** The 403 of a rule write, in words every build's answer fits. */
const RULE_WRITE_REFUSED =
  "You may not change this organization's rules, or an action the rule uses is not available to it.";

export const createOrgRuleRoute = v2Route({
  method: "post",
  path: "/org/rules",
  ...shared,
  summary: "Make an organization rule",
  description:
    "Makes a rule for every vault of the organization. It is enforced when the call returns, and is read after the rules already there.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createOrgRuleBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new rule.",
      content: { "application/json": { schema: orgRuleSchema } },
    },
    403: errorJson(RULE_WRITE_REFUSED),
  },
});

export const getOrgRuleRoute = v2Route({
  method: "get",
  path: "/org/rules/{id}",
  ...shared,
  summary: "Read an organization rule",
  request: { params: idParams("The rule's id.") },
  responses: {
    200: {
      description: "The rule.",
      content: { "application/json": { schema: orgRuleSchema } },
    },
    404: errorJson("No such rule in this organization."),
  },
});

export const updateOrgRuleRoute = v2Route({
  method: "patch",
  path: "/org/rules/{id}",
  ...shared,
  summary: "Change an organization rule",
  description:
    "Changes the fields sent and leaves the rest. The change is enforced when the call returns.",
  request: {
    params: idParams("The rule's id."),
    body: {
      required: true,
      content: { "application/json": { schema: updateOrgRuleBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The rule after the change.",
      content: { "application/json": { schema: orgRuleSchema } },
    },
    403: errorJson(RULE_WRITE_REFUSED),
    404: errorJson("No such rule in this organization."),
  },
});

export const deleteOrgRuleRoute = v2Route({
  method: "delete",
  path: "/org/rules/{id}",
  ...shared,
  summary: "Remove an organization rule",
  description: "The rule stops being enforced when the call returns.",
  request: { params: idParams("The rule's id.") },
  responses: {
    204: { description: "Removed." },
    404: errorJson("No such rule in this organization."),
  },
});

export const registerOrgRuleRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listOrgRulesRoute, async (c) => {
    const { organizationId } = c.get("auth");
    const rules = await listPolicyRules({ organizationId }, "draft");
    return c.json(
      { data: await withVaults(organizationId, rules), nextCursor: null },
      200,
    );
  });

  app.openapi(createOrgRuleRoute, async (c) => {
    const auth = c.get("auth");
    const body = c.req.valid("json");
    const who = await identitiesIn(auth, body.identities);
    const input = checked(createPolicyRuleSchema, {
      ...body,
      targets: targetsIn(body.targets),
      identities: who.identities,
      conditions: conditionsIn(body.conditions),
    });
    const rule = await withAuditTx(
      (tx) =>
        createPolicyRule(scopeOf(auth), input, auth.userId, tx, {
          profileIds: who.profileIds,
        }),
      (made) => ({
        ...auditBase(auth),
        action: AUDIT_ACTIONS.CREATE,
        metadata: { ruleId: made.id, name: made.name },
      }),
    );
    const [answer] = await withVaults(auth.organizationId, [rule]);
    return c.json(answer ?? toWire(rule), 201);
  });

  app.openapi(getOrgRuleRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { organizationId } = c.get("auth");
    const rule = await getPolicyRule({ organizationId }, id);
    const [answer] = await withVaults(organizationId, [rule]);
    return c.json(answer ?? toWire(rule), 200);
  });

  app.openapi(updateOrgRuleRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const who = await identitiesIn(auth, body.identities);
    const sent = {
      ...body,
      ...("targets" in body ? { targets: targetsIn(body.targets) } : {}),
      ...("identities" in body ? { identities: who.identities } : {}),
      ...("conditions" in body
        ? { conditions: conditionsIn(body.conditions) }
        : {}),
    };
    const input = checked(updatePolicyRuleSchema, sent);
    const rule = await withAuditTx(
      (tx) =>
        updatePolicyRule(scopeOf(auth), id, input, auth.userId, tx, {
          profileIds: who.profileIds,
        }),
      () => ({
        ...auditBase(auth),
        action: AUDIT_ACTIONS.UPDATE,
        metadata: { ruleId: id },
      }),
    );
    const [answer] = await withVaults(auth.organizationId, [rule]);
    return c.json(answer ?? toWire(rule), 200);
  });

  app.openapi(deleteOrgRuleRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await withAuditTx(
      (tx) => deletePolicyRule(scopeOf(auth), id, auth.userId, tx),
      () => ({
        ...auditBase(auth),
        action: AUDIT_ACTIONS.DELETE,
        metadata: { ruleId: id },
      }),
    );
    return c.body(null, 204);
  });
};
