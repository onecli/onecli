import { V2ApiError } from "@/lib/api/v2-client";
import type {
  OrgApp,
  OrgAppField,
  OrgAppFields,
  OrgAppSummary,
} from "@/lib/api/v2-org-apps";

/**
 * The words and small rules of the screens for an organization's own OAuth
 * apps, kept apart from the components so each can be tested without
 * drawing anything.
 */

/** Whose OAuth app an app's sign-ins use, as the list's answer says it. */
export type AppClient =
  /** The organization's own, saved, on and with its secret. */
  | "own"
  /** Saved by the organization, but turned off. */
  | "own_off"
  /** Saved by the organization, but with no secret stored. */
  | "own_no_secret"
  /** The one this server has for the app. */
  | "server"
  /** None: the app cannot sign in until one is added. */
  | "none";

type ClientFacts = Pick<
  OrgAppSummary,
  "configured" | "enabled" | "hasClientSecret" | "serverApp"
>;

/**
 * Whose OAuth app is in use. Settings that are off or have no secret are
 * not used, so the server's own app, when it has one, still is.
 */
export const appClient = (app: ClientFacts): AppClient => {
  if (app.configured && app.enabled && app.hasClientSecret) return "own";
  if (app.configured && !app.enabled) return "own_off";
  if (app.configured) return "own_no_secret";
  return app.serverApp ? "server" : "none";
};

/** The few words beside an app in the list. */
export const clientWords = (client: AppClient): string => {
  switch (client) {
    case "own":
      return "Your own app";
    case "own_off":
      return "Your own app, turned off";
    case "own_no_secret":
      return "Your own app, no secret saved";
    case "server":
      return "OneCLI's app";
    case "none":
      return "Needs setup";
  }
};

/** The line under an app's name on its own page. */
export const clientLine = (app: ClientFacts, name: string): string => {
  switch (appClient(app)) {
    case "own":
      return `Sign-ins to ${name} use your own OAuth app.`;
    case "own_off":
      return app.serverApp
        ? `Your own OAuth app is turned off, so sign-ins to ${name} use OneCLI's. Save it again to turn it on.`
        : `Your own OAuth app is turned off, so ${name} cannot connect. Save it again to turn it on.`;
    case "own_no_secret":
      return app.serverApp
        ? `Your own OAuth app has no secret saved, so sign-ins to ${name} use OneCLI's.`
        : `Your own OAuth app has no secret saved, so ${name} cannot connect.`;
    case "server":
      return `Sign-ins to ${name} use OneCLI's OAuth app unless you add your own.`;
    case "none":
      return `Add your own OAuth app to connect ${name}.`;
  }
};

/** What the form holds: each field's text, by field name. */
export type OrgAppDraft = Record<string, string>;

/**
 * The form's first values: the saved settings that are not secret, and a
 * field with choices on its saved choice, else on the one it starts from.
 * A secret field always starts empty: no answer ever carries one.
 */
export const firstDraft = (
  fields: readonly OrgAppField[],
  saved: OrgApp["settings"],
): OrgAppDraft => {
  const draft: OrgAppDraft = {};
  for (const field of fields) {
    if (field.isSecret) {
      draft[field.name] = "";
      continue;
    }
    const stored = saved[field.name] ?? "";
    if (field.options === null) {
      draft[field.name] = stored;
      continue;
    }
    const known = field.options.some((option) => option.id === stored);
    draft[field.name] = known ? stored : (field.defaultValue ?? "");
  }
  return draft;
};

const typed = (field: OrgAppField, draft: OrgAppDraft): string => {
  const text = draft[field.name] ?? "";
  // A secret is sent as it was typed. Only one that is all blanks is empty.
  return field.isSecret ? (text.trim() === "" ? "" : text) : text.trim();
};

/**
 * The fields still to fill before a save: every required setting that is
 * not secret, and the secret too unless one is stored already.
 */
export const missingFields = (
  fields: readonly OrgAppField[],
  draft: OrgAppDraft,
  hasClientSecret: boolean,
): OrgAppField[] =>
  fields.filter(
    (field) =>
      !field.isOptional &&
      typed(field, draft) === "" &&
      !(field.isSecret && hasClientSecret),
  );

/**
 * What a save sends. A secret field left empty is left out, which keeps
 * the stored secret. Only fields the app declares are sent.
 */
export const fieldsToSave = (
  fields: readonly OrgAppField[],
  draft: OrgAppDraft,
): OrgAppFields => {
  const body: OrgAppFields = {};
  for (const field of fields) {
    const text = typed(field, draft);
    if (field.isSecret && text === "") continue;
    body[field.name] = text;
  }
  return body;
};

/**
 * Whether the form holds anything the saved settings do not: a setting
 * that differs, or a secret typed in. A save disconnects accounts, so one
 * that would change nothing is not offered.
 */
export const isChanged = (
  fields: readonly OrgAppField[],
  draft: OrgAppDraft,
  saved: OrgApp["settings"],
): boolean => {
  const first = firstDraft(fields, saved);
  return fields.some((field) =>
    field.isSecret
      ? typed(field, draft) !== ""
      : typed(field, draft) !== (first[field.name] ?? "").trim(),
  );
};

/** The draft after a save: the same, with every secret field empty. */
export const withoutSecrets = (
  fields: readonly OrgAppField[],
  draft: OrgAppDraft,
): OrgAppDraft => {
  const next: OrgAppDraft = { ...draft };
  for (const field of fields) if (field.isSecret) next[field.name] = "";
  return next;
};

/** The connected accounts a save or a removal disconnects. */
export const dependentCount = (app: Pick<OrgApp, "dependents">): number =>
  app.dependents.orgConnections + app.dependents.vaultConnections;

/** "1 connected account" or "3 connected accounts". */
export const accountsWords = (count: number): string =>
  count === 1 ? "1 connected account" : `${count} connected accounts`;

/** What a save does to the accounts connected now, in a sentence. */
export const saveEffect = (count: number, name: string): string =>
  count === 0
    ? `No ${name} account is connected now, so nothing is disconnected.`
    : `${accountsWords(count)} will be disconnected. Each has to be connected again, with your own app.`;

/** What a removal does to the accounts connected now, in a sentence. */
export const removeEffect = (
  count: number,
  name: string,
  serverApp: boolean,
): string => {
  const after = serverApp
    ? `New ${name} sign-ins go back to OneCLI's app.`
    : `${name} cannot connect until you add an OAuth app again.`;
  return count === 0
    ? after
    : `${accountsWords(count)} will be disconnected. ${after}`;
};

/** The callback URL of an app that has an OAuth app of its own. */
export const appCallbackUrl = (apiOrigin: string, provider: string): string =>
  `${apiOrigin}/v1/apps/${provider}/callback`;

/** The one callback URL every app of a group shares. */
export const groupCallbackUrl = (apiOrigin: string, groupId: string): string =>
  `${apiOrigin}/v1/apps/oauth/${groupId}/callback`;

/** The callback URL to paste into the OAuth app made for `app`. */
export const callbackUrl = (
  apiOrigin: string,
  app: Pick<OrgAppSummary, "provider" | "group">,
): string =>
  app.group === null
    ? appCallbackUrl(apiOrigin, app.provider)
    : groupCallbackUrl(apiOrigin, app.group.id);

export interface OrgAppProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

const known = (message: string): OrgAppProblem => ({
  message,
  requestId: null,
});

/**
 * What to tell the person when "Save" is refused. The sentences are
 * written here, by status, and not copied from the API's message.
 */
export const saveProblem = (error: unknown): OrgAppProblem => {
  const failed = "Could not save. Nothing changed. Try again.";
  if (!(error instanceof V2ApiError))
    return { message: failed, requestId: null };
  switch (error.status) {
    case 400:
    case 422:
      return known(
        "These settings were not accepted. Check each field, then save again.",
      );
    case 403:
      return known("You do not have permission to change this app.");
    case 404:
      return known("This app no longer takes an OAuth app of your own.");
  }
  return { message: failed, requestId: error.requestId };
};

/** What to tell the person when "Remove" is refused. */
export const removeProblem = (error: unknown): OrgAppProblem => {
  const failed = "Could not remove it. Nothing changed. Try again.";
  if (!(error instanceof V2ApiError))
    return { message: failed, requestId: null };
  if (error.status === 404)
    return known("It is already removed. Close this and it will go.");
  if (error.status === 403)
    return known("You do not have permission to change this app.");
  return { message: failed, requestId: error.requestId };
};

/** The App config tab's line, shared by the tab and its skeleton. */
export const ORG_APPS_LINE =
  "When people sign in to an app, OneCLI uses an OAuth app. Use your own for any of these.";
