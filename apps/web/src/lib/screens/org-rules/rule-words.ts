import type {
  OrgRule,
  OrgRuleCreate,
  OrgRuleUpdate,
} from "@/lib/api/v2-org-rules";

/**
 * The words and shapes of Settings > Organization > Rules, kept apart from
 * the components so each is tested on its own.
 */

/** What a rule does, in the screen's words. */
export type Does = "allow" | "ask" | "never";

/** The windows a limit counts over. */
export type Window = "minute" | "hour" | "day";

export const WINDOWS: readonly Window[] = ["minute", "hour", "day"];

/** The highest limit the API takes. */
export const LIMIT_MAX = 1_000_000;

export const DOES: readonly Does[] = ["allow", "ask", "never"];

export const DOES_LABEL: Record<Does, string> = {
  allow: "Allow",
  ask: "Ask",
  never: "Never",
};

/** "Ask" is stored as allow with approval, "Never" as block. */
export const doesOf = (rule: Pick<OrgRule, "action" | "requireApproval">) =>
  rule.action === "block" ? "never" : rule.requireApproval ? "ask" : "allow";

/**
 * The stored fields for a choice. Never carries no modifier: the API
 * refuses a limit or approval on a block rule, so both are cleared.
 */
export const actionFields = (does: Does) =>
  does === "never"
    ? {
        action: "block" as const,
        requireApproval: false,
        rateLimit: null,
        rateLimitWindow: null,
      }
    : { action: "allow" as const, requireApproval: does === "ask" };

/** "600 per hour", or null when the rule has no limit. */
export const limitText = (
  rule: Pick<OrgRule, "rateLimit" | "rateLimitWindow">,
): string | null =>
  rule.rateLimit !== null && rule.rateLimitWindow !== null
    ? `${rule.rateLimit.toLocaleString("en-US")} per ${rule.rateLimitWindow}`
    : null;

type Identity = OrgRule["identities"][number];

/** The vault ids a rule names. Empty: it applies to every vault. */
export const vaultIdsOf = (rule: Pick<OrgRule, "identities">): string[] =>
  rule.identities.filter((i) => i.type === "vault").map((i) => i.id);

/** Who else a rule names: people, groups, or an agent on an older rule. */
export const othersOf = (rule: Pick<OrgRule, "identities">): Identity[] =>
  rule.identities.filter((i) => i.type !== "vault");

const counted = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/**
 * Whom a rule covers, in words. Vault names come from `names`; a vault
 * not in it shows as "1 more vault". A rule that also names people,
 * groups or an agent says so, so a confirm never claims less than the
 * rule does.
 */
export const appliesTo = (
  rule: Pick<OrgRule, "identities">,
  names: ReadonlyMap<string, string> = new Map(),
): string => {
  const vaults = vaultIdsOf(rule);
  const others = othersOf(rule).length;
  const where =
    vaults.length === 0
      ? "Every vault"
      : (() => {
          const known = vaults.flatMap((id) => {
            const name = names.get(id);
            return name ? [name] : [];
          });
          const unknown = vaults.length - known.length;
          return [
            ...known,
            ...(unknown > 0
              ? [counted(unknown, "more vault", "more vaults")]
              : []),
          ].join(", ");
        })();
  return others === 0
    ? where
    : `${where}, for ${counted(others, "named person or group", "named people or groups")}`;
};

type Target = OrgRule["targets"][number];

/** One target, as the table shows it in mono. */
export const targetText = (target: Target): string => {
  switch (target.kind) {
    case "network": {
      const where = `${target.hostPattern}${target.pathPattern ?? ""}`;
      return target.method ? `${target.method} ${where}` : where;
    }
    case "app":
      return target.tools.length > 0
        ? `${target.provider}: ${target.tools.join(", ")}`
        : `${target.provider}: every tool`;
    case "connection":
      return target.tools.length > 0
        ? `connection: ${target.tools.join(", ")}`
        : "connection: every tool";
    case "secret":
      return target.secretId ? "one service" : "every service";
  }
};

export const targetsText = (rule: Pick<OrgRule, "targets">): string =>
  rule.targets.length === 0
    ? "every request"
    : rule.targets.map(targetText).join(" · ");

/** The two kinds of target this dialog writes. */
export type RequestsTo = "host" | "app";

/** Where a rule applies: every vault, or the vaults chosen. */
export type AppliesTo = "every" | "chosen";

export interface RuleForm {
  name: string;
  requestsTo: RequestsTo;
  host: string;
  path: string;
  provider: string;
  tools: string[];
  appliesTo: AppliesTo;
  vaultIds: string[];
  does: Does;
  limitOn: boolean;
  limit: string;
  window: Window;
}

export const EMPTY_FORM: RuleForm = {
  name: "",
  requestsTo: "host",
  host: "",
  path: "",
  provider: "",
  tools: [],
  appliesTo: "every",
  vaultIds: [],
  does: "never",
  limitOn: false,
  limit: "",
  window: "hour",
};

/**
 * Whether the dialog can show and write this rule's target. A rule made
 * elsewhere may hold a shape it does not draw (a service, a connection,
 * several targets, a method): its target is then shown as text and never
 * sent, so saving keeps it as it is.
 */
export const targetEditable = (rule: Pick<OrgRule, "targets">): boolean => {
  if (rule.targets.length !== 1) return false;
  const [only] = rule.targets;
  if (only?.kind === "network") return only.method === null;
  return only?.kind === "app" && only.connectionScope === null;
};

/**
 * Whether the dialog may write this rule's identities. It writes vaults
 * only, so a rule that also names people or groups keeps all of
 * them: its "Applies to" is shown, not sent.
 */
export const appliesEditable = (rule: Pick<OrgRule, "identities">): boolean =>
  othersOf(rule).length === 0;

export const formOf = (rule: OrgRule): RuleForm => {
  const [only] = rule.targets;
  const network = only?.kind === "network" ? only : null;
  const app = only?.kind === "app" ? only : null;
  const vaultIds = vaultIdsOf(rule);
  return {
    name: rule.name,
    requestsTo: app ? "app" : "host",
    host: network?.hostPattern ?? "",
    path: network?.pathPattern ?? "",
    provider: app?.provider ?? "",
    tools: app?.tools ?? [],
    appliesTo: vaultIds.length > 0 ? "chosen" : "every",
    vaultIds,
    does: doesOf(rule),
    limitOn: rule.rateLimit !== null,
    limit: rule.rateLimit === null ? "" : String(rule.rateLimit),
    window:
      rule.rateLimitWindow === "minute" || rule.rateLimitWindow === "day"
        ? rule.rateLimitWindow
        : "hour",
  };
};

export type FormField = "name" | "host" | "provider" | "vaults" | "limit";

/** Per field, what stops the form from being sent. Empty: it may go. */
export const formProblems = (
  form: RuleForm,
  checks: { target: boolean; applies: boolean },
): Partial<Record<FormField, string>> => {
  const problems: Partial<Record<FormField, string>> = {};
  if (!form.name.trim()) problems.name = "Give the rule a name.";
  if (checks.target && form.requestsTo === "host" && !form.host.trim())
    problems.host = "Name the host the rule is about.";
  if (checks.target && form.requestsTo === "app" && !form.provider)
    problems.provider = "Pick the app the rule is about.";
  if (
    checks.applies &&
    form.appliesTo === "chosen" &&
    form.vaultIds.length === 0
  )
    problems.vaults = "Choose at least one vault.";
  if (limitShown(form.does) && form.limitOn) {
    const n = Number(form.limit.trim());
    if (!form.limit.trim() || !Number.isInteger(n) || n < 1)
      problems.limit = "At least 1";
    else if (n > LIMIT_MAX) problems.limit = "At most 1,000,000";
  }
  return problems;
};

/**
 * A limit is set only on an Allow rule. An Ask rule waits for a person,
 * so this screen does not offer one there.
 */
export const limitShown = (does: Does): boolean => does === "allow";

const limitFields = (form: RuleForm) =>
  limitShown(form.does) && form.limitOn
    ? { rateLimit: Number(form.limit.trim()), rateLimitWindow: form.window }
    : { rateLimit: null, rateLimitWindow: null };

/**
 * Whether the form changes the limit `before` holds. An edit sends the
 * limit only then: the server checks the plan for any limit it is sent, so
 * renaming a rule on a plan without limits keeps the limit it has.
 */
export const limitChanged = (
  form: RuleForm,
  before: Pick<OrgRule, "rateLimit" | "rateLimitWindow">,
): boolean => {
  const after = limitFields(form);
  return (
    after.rateLimit !== before.rateLimit ||
    after.rateLimitWindow !== before.rateLimitWindow
  );
};

const targetOf = (form: RuleForm) =>
  form.requestsTo === "app"
    ? { kind: "app" as const, provider: form.provider, tools: form.tools }
    : {
        kind: "network" as const,
        hostPattern: form.host.trim(),
        ...(form.path.trim() ? { pathPattern: form.path.trim() } : {}),
      };

const identitiesOf = (form: RuleForm) =>
  form.appliesTo === "chosen"
    ? form.vaultIds.map((id) => ({ type: "vault" as const, id }))
    : [];

export const createBody = (form: RuleForm): OrgRuleCreate => {
  const does = actionFields(form.does);
  const identities = identitiesOf(form);
  return {
    name: form.name.trim(),
    action: does.action,
    requireApproval: does.requireApproval,
    targets: [targetOf(form)],
    ...(identities.length > 0 ? { identities } : {}),
    ...(limitShown(form.does) && form.limitOn
      ? {
          rateLimit: Number(form.limit.trim()),
          rateLimitWindow: form.window,
        }
      : {}),
  };
};

/** An Ask rule's stored limit, which an edit keeps as it is. */
export const keptLimit = (form: RuleForm): string | null =>
  form.does === "ask" && form.limitOn && form.limit
    ? `${Number(form.limit).toLocaleString("en-US")} per ${form.window}`
    : null;

/**
 * An edit sends name and action, the vaults when the dialog may write
 * them, and the target only when it could draw it. Conditions are never
 * sent, so they stay as they are. Allow sends its limit (or none) when it
 * differs from the rule's, Never clears it, and Ask keeps whatever limit
 * the rule has.
 */
export const updateBody = (
  form: RuleForm,
  send: { target: boolean; applies: boolean },
  before: Pick<OrgRule, "rateLimit" | "rateLimitWindow">,
): OrgRuleUpdate => ({
  name: form.name.trim(),
  ...actionFields(form.does),
  ...(limitShown(form.does) && limitChanged(form, before)
    ? limitFields(form)
    : {}),
  ...(send.applies ? { identities: identitiesOf(form) } : {}),
  ...(send.target ? { targets: [targetOf(form)] } : {}),
});

/** The rules tab's line, shared by the tab and its skeleton. */
export const RULES_LINE =
  "Rules on top of every vault's permissions. The strictest one wins: a rule can block or ask, never allow more.";
