import { hostPatternSchema } from "@onecli/api/validations/secret";
import { V2ApiError } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type { NewKey } from "@/lib/api/v2-services";
import {
  keyValueOf,
  type KeySource,
  type KeyValueInput,
} from "@/lib/api/v2-sources";

/**
 * The rules of `POST /v2/vaults/{id}/services`, checked before the call so
 * the person is told in the field. The API checks again and decides.
 */
export const NAME_MAX = 255;
export const VALUE_MAX = 10000;
export const HOST_MAX = 1000;
export const PATH_MAX = 1000;

/** What a new API key is sent as, until the person says otherwise. */
export const DEFAULT_HEADER = "Authorization";
export const DEFAULT_FORMAT = "Bearer {value}";
/** Where the key goes in the format. */
export const VALUE_MARK = "{value}";

/**
 * The providers whose keys the vault stores. Each is paid for by a
 * subscription (Claude, ChatGPT) or an API key from the provider's console.
 * `id` is the secret type the API stores it under.
 */
export const LLM_PROVIDERS = [
  {
    id: "anthropic",
    name: "Anthropic",
    icon: "/icons/anthropic.svg",
    darkIcon: "/icons/anthropic-light.svg",
    host: "api.anthropic.com",
    keyLabel: "Anthropic API key",
    keyUrl: "https://platform.claude.com/settings/keys",
    planLabel: "Claude subscription",
    planUrl: "https://claude.ai/upgrade",
  },
  {
    id: "openai",
    name: "OpenAI",
    icon: "/icons/openai-mark.svg",
    darkIcon: "/icons/openai-mark-light.svg",
    host: "api.openai.com",
    keyLabel: "OpenAI API key",
    keyUrl: "https://platform.openai.com/api-keys",
    planLabel: "ChatGPT subscription",
    planUrl: "https://chatgpt.com/pricing",
  },
] as const;

export type LlmProvider = (typeof LLM_PROVIDERS)[number]["id"];

export const isLlmProvider = (value: string): value is LlmProvider =>
  LLM_PROVIDERS.some((provider) => provider.id === value);

/** What is wrong with a field, as a sentence, or null when it may be sent. */
export const nameProblem = (name: string): string | null => {
  const trimmed = name.trim();
  if (trimmed === "") return "Give the key a name.";
  if (trimmed.length > NAME_MAX)
    return `Use ${NAME_MAX} characters or fewer for the name.`;
  return null;
};

export const valueProblem = (value: string): string | null => {
  const trimmed = value.trim();
  if (trimmed === "") return "Paste the key.";
  if (trimmed.length > VALUE_MAX)
    return `A key can be ${VALUE_MAX} characters at most.`;
  return null;
};

export const hostProblem = (host: string): string | null => {
  const trimmed = host.trim();
  if (trimmed === "") return "Say which host the key is for.";
  if (trimmed.length > HOST_MAX)
    return `Use ${HOST_MAX} characters or fewer for the host.`;
  if (trimmed.includes("://")) return "Enter the host alone, without https://.";
  if (trimmed.includes("/"))
    return "Enter the host alone. A path goes in the path field.";
  if (/\s/.test(trimmed)) return "A host has no spaces.";
  // The API's own rule, for what is left: the shape of a wildcard.
  if (!hostPatternSchema.safeParse(trimmed).success)
    return "This host is not allowed. Use one like api.example.com, or *.example.com.";
  return null;
};

/** The characters an HTTP header name may hold (RFC 9110, token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export const headerProblem = (header: string): string | null => {
  const trimmed = header.trim();
  if (trimmed === "") return "Name the header the key is sent in.";
  if (!HEADER_NAME.test(trimmed))
    return "A header name has letters, numbers and dashes, and no spaces.";
  return null;
};

/** Empty is allowed: the key is then used on every path of the host. */
export const pathProblem = (path: string): string | null => {
  const trimmed = path.trim();
  if (trimmed === "") return null;
  if (trimmed.length > PATH_MAX)
    return `Use ${PATH_MAX} characters or fewer for the path.`;
  if (!trimmed.startsWith("/"))
    return "A path starts with /, for example /v1/*.";
  if (/\s/.test(trimmed)) return "A path has no spaces.";
  return null;
};

/** How a key is sent: the four ways the API can put it into a request. */
export const SENT_AS = [
  { id: "bearer", label: "Bearer token" },
  { id: "header", label: "Custom header" },
  { id: "param", label: "URL parameter" },
  { id: "path", label: "URL path" },
] as const;

export type SentAs = (typeof SENT_AS)[number]["id"];

export const isSentAs = (value: string): value is SentAs =>
  SENT_AS.some((way) => way.id === value);

export interface ApiKeyFields {
  name: string;
  value: string;
  host: string;
  sentAs: SentAs;
  /** Custom header: its name. */
  header: string;
  /** URL parameter: its name. */
  param: string;
  /** URL path: the path with {value} where the key goes, e.g. /bot{value}. */
  pathTemplate: string;
  /** Limit to a path, any way: empty means every path of the host. */
  path: string;
}

/**
 * What Add service opens on, when a link asked for something: an app of
 * the catalogue by its id, a host for a custom key, or the LLM key tab
 * (every provider is on it, each with its ways to pay, so the link names
 * no provider and no way), or the tab of a kind with nothing picked (an
 * empty Apps or API keys list). All come from a link or a button, so the
 * app is only looked for in the list and the host only fills a field the
 * person can change.
 */
export type AddServiceStart =
  | { app: string }
  | { host: string }
  | { llm: true }
  | { kind: "app" | "api_key" };

export const EMPTY_API_KEY: ApiKeyFields = {
  name: "",
  value: "",
  host: "",
  sentAs: "bearer",
  header: "",
  param: "",
  pathTemplate: "",
  path: "",
};

/** The examples a person can press to see a filled form. */
export const API_KEY_EXAMPLES: {
  name: string;
  fields: Partial<ApiKeyFields>;
}[] = [
  {
    name: "Airtable",
    fields: { name: "Airtable", host: "api.airtable.com", sentAs: "bearer" },
  },
  {
    name: "Google Maps",
    fields: {
      name: "Google Maps",
      host: "maps.googleapis.com",
      sentAs: "param",
      param: "key",
    },
  },
  {
    name: "Telegram Bot",
    fields: {
      name: "Telegram Bot",
      host: "api.telegram.org",
      sentAs: "path",
      pathTemplate: "/bot{value}",
    },
  },
];

/** A query parameter's name: no spaces, =, & or #. */
export const paramProblem = (param: string): string | null => {
  const trimmed = param.trim();
  if (trimmed === "") return "Name the URL parameter the key is sent as.";
  if (/[\s=&#]/.test(trimmed))
    return "A parameter name has no spaces, =, & or #.";
  return null;
};

/** A path template: starts with /, holds {value} once. */
export const pathTemplateProblem = (template: string): string | null => {
  const trimmed = template.trim();
  if (trimmed === "")
    return `Give the path, with ${VALUE_MARK} where the key goes.`;
  if (!trimmed.startsWith("/")) return "A path starts with /.";
  if (/\s/.test(trimmed)) return "A path has no spaces.";
  if (trimmed.split(VALUE_MARK).length !== 2)
    return `Put ${VALUE_MARK} in the path once, for example /bot${VALUE_MARK}.`;
  return null;
};

export type ApiKeyProblems = Partial<Record<keyof ApiKeyFields, string>>;

const kept = <T extends string>(
  found: Record<T, string | null>,
): Partial<Record<T, string>> => {
  const out: Partial<Record<T, string>> = {};
  for (const field of Object.keys(found) as T[]) {
    const problem = found[field];
    if (problem) out[field] = problem;
  }
  return out;
};

/** Only the fields the chosen way reads are checked, and the value only
 *  when it is pasted (`sourced`: it is read from a secret manager). */
export const apiKeyProblems = (
  fields: ApiKeyFields,
  sourced = false,
): ApiKeyProblems =>
  kept({
    name: nameProblem(fields.name),
    value: sourced ? null : valueProblem(fields.value),
    host: hostProblem(fields.host),
    header: fields.sentAs === "header" ? headerProblem(fields.header) : null,
    param: fields.sentAs === "param" ? paramProblem(fields.param) : null,
    pathTemplate:
      fields.sentAs === "path"
        ? pathTemplateProblem(fields.pathTemplate)
        : null,
    path: fields.sentAs === "path" ? null : pathProblem(fields.path),
  });

/** The injection config for the chosen way. */
export const apiKeyInjection = (
  fields: ApiKeyFields,
): NonNullable<Extract<NewKey, { kind: "api_key" }>["injectionConfig"]> => {
  switch (fields.sentAs) {
    case "bearer":
      return { headerName: DEFAULT_HEADER, valueFormat: DEFAULT_FORMAT };
    case "header":
      return { headerName: fields.header.trim() };
    case "param":
      return { paramName: fields.param.trim() };
    case "path":
      return { pathTemplate: fields.pathTemplate.trim() };
  }
};

/** The body for an API key: its pasted value, or the source it reads it
 *  from. Call only when `apiKeyProblems` found none. */
export const apiKeyBody = (
  fields: ApiKeyFields,
  source: KeySource | null = null,
): NewKey => {
  const path = fields.sentAs === "path" ? "" : fields.path.trim();
  return {
    kind: "api_key",
    name: fields.name.trim(),
    ...keyValueOf(fields.value, source),
    hostPattern: fields.host.trim(),
    ...(path ? { pathPattern: path } : {}),
    injectionConfig: apiKeyInjection(fields),
  };
};

export interface LlmKeyFields {
  provider: LlmProvider;
  value: KeyValueInput;
}

/**
 * The body for an LLM key. Call only when `valueProblem` found none. It
 * has no name: the API names it by the kind of key ("Anthropic API key",
 * then "Anthropic API key 2"; "Claude account" for a pasted subscription
 * token), and never after anything in the key, since an agent session can read a name.
 */
export const llmKeyBody = (fields: LlmKeyFields): NewKey => ({
  kind: "llm_key",
  ...fields.value,
  provider: fields.provider,
});

export interface AddServiceProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

const NOT_ADDED = "Could not add the service. Nothing changed. Try again.";

/**
 * What to tell the person when adding a key is refused. The sentences are
 * written here, by status. One is the API's own: a provider's refusal of an
 * LLM key, which names the provider and is written for the person.
 */
export const addServiceProblem = (error: unknown): AddServiceProblem => {
  if (!(error instanceof V2ApiError))
    return { message: NOT_ADDED, requestId: null };
  const known = (message: string) => ({ message, requestId: null });
  switch (error.status) {
    case 400:
    case 422:
      // The provider refused an LLM key: the API's sentence names the
      // provider and is written for the person.
      if (
        error.details?.some((d) => d.field === "value" && d.issue === "refused")
      )
        return known(error.message);
      return known(
        "Not added. The API did not accept these details. Go back and check the host and how the key is sent.",
      );
    case 403:
      return known("You do not have permission to add to this vault.");
    case 404:
      return known("This vault no longer exists. Pick another one.");
    case 409:
      // One status for two reasons: the name is taken, or the same request
      // is still running. The API's sentence is not shown.
      return known(
        "Not added. This vault may already have a service with this name. If you only just tried, wait a moment and try again.",
      );
    case 429:
      return known("Too many requests. Wait a moment and try again.");
  }
  return { message: NOT_ADDED, requestId: error.requestId };
};

/** Why a connect from Add service stopped before the app was in the vault. */
export type ConnectStop =
  | "blocked"
  | "closed"
  | "failed"
  | "existing"
  | "needs_setup"
  | "elsewhere";

/**
 * What to tell the person when the connect window did not put the app
 * where it was going (`destination`: a vault's name, or the organization).
 * Each one leaves the dialog where it was, with Try again.
 */
export const connectProblem = (
  stop: ConnectStop,
  appName: string,
  destination: string,
): string => {
  switch (stop) {
    case "blocked":
      return "The browser blocked the connect window. Allow pop-ups for this site, then try again.";
    case "closed":
      return `The window was closed before ${appName} was connected. Nothing was added.`;
    case "failed":
      return `Could not connect ${appName}. Nothing was added to ${destination}. Try again.`;
    case "existing":
      return `This ${appName} account was already in ${destination}. It was updated, and nothing new was added.`;
    case "needs_setup":
      return `${appName} needs to be set up for this organization before it can connect.`;
    case "elsewhere":
      return `${appName} was not added to ${destination}. Try again from here.`;
  }
};

/** How many apps the grid shows at a time: with the tile that asks for a
 *  missing app, which leads every page, four rows of four. */
export const APPS_PER_PAGE = 15;

/**
 * The apps that lead the grid, in this order: a choice of ours, not a
 * count. The people who set OneCLI up are developers giving an agent their
 * tools, so the first page is the tools a developer's agent works with.
 * The rest follow in the list's own order.
 */
export const LEADING_APPS: readonly string[] = [
  // The LLM providers, which only All services lists.
  "anthropic",
  "openai",
  // The first page: what a developer's agent is given first.
  "github",
  "linear",
  "aws",
  "notion",
  "supabase",
  "vercel",
  "cloudflare",
  "sentry",
  "attio",
  "flyio",
  "fathom",
  "fireflies",
  "granola",
  "posthog",
  // The second way in to two of them.
  "github-app",
  "aws-role",
  // More of a developer's tools.
  "gitlab",
  "bitbucket",
  "jira",
  "stripe",
  "datadog",
  "pagerduty",
  "resend",
  // Then mail, calendars and documents, each family together.
  "gmail",
  "google-calendar",
  "google-drive",
  "google-sheets",
  "outlook-mail",
  "outlook-calendar",
  "microsoft-word",
  "linkedin",
  "google-search-console",
];

/**
 * The LLM providers as tiles of the apps grid, for All services. A provider
 * is no app: nothing connects it. Its tile is a way to its tab, where its
 * key is added, so a press on one opens the LLM key tab (`isLlmProvider`
 * tells them from an app, whose id is never a provider's).
 */
export const LLM_PROVIDER_TILES: readonly App[] = LLM_PROVIDERS.map(
  ({ id, name, icon, darkIcon }) => ({
    id,
    name,
    description: "",
    icon,
    darkIcon,
    connection: "api_key",
    database: false,
    setup: "ready",
    available: true,
  }),
);

/** The leading apps first, in their order; then the rest as they came. */
export const leadingFirst = (apps: readonly App[]): App[] => {
  const rank = new Map(LEADING_APPS.map((id, n) => [id, n]));
  const leading = [...apps]
    .filter((app) => rank.has(app.id))
    .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  const rest = apps.filter((app) => !rank.has(app.id));
  return [...leading, ...rest];
};

/**
 * The apps whose name holds what was typed. With nothing typed, the
 * leading ones come first. A search lists by name, whatever leads the
 * grid (the LLM providers' tiles too): the person is reading names.
 */
export const matchingApps = (apps: readonly App[], query: string): App[] => {
  const q = query.trim().toLowerCase();
  return q === ""
    ? leadingFirst(apps)
    : apps
        .filter((app) => app.name.toLowerCase().includes(q))
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        );
};

export interface AppsPage {
  apps: App[];
  /** From 1. A page past the end is the last one. */
  page: number;
  pages: number;
  /** How many apps match in all. */
  total: number;
}

export const appsPage = (
  apps: readonly App[],
  query: string,
  page: number,
): AppsPage => {
  const found = matchingApps(apps, query);
  const pages = Math.max(1, Math.ceil(found.length / APPS_PER_PAGE));
  const at = Math.min(Math.max(1, Math.trunc(page) || 1), pages);
  return {
    apps: found.slice((at - 1) * APPS_PER_PAGE, at * APPS_PER_PAGE),
    page: at,
    pages,
    total: found.length,
  };
};
