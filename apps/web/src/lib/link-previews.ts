import type { Metadata } from "next";
import { getApp } from "@onecli/api/apps/registry";
import { readVaultLink, type VaultLinkAsk } from "@/lib/dashboard/vault-link";

/**
 * The words of the card a chat app draws for a link a person is sent:
 * the agent's "Tap to add Gmail: <link>", the gateway's approve link, the
 * claim link of an agent sign-up. Each is a step of a flow the message
 * already started, so the card says what that step is.
 *
 * The title goes through the root template (`Connect Gmail - OneCLI`), and
 * the card takes both from the page's metadata (`lib/site-metadata.ts`).
 * A chat app shows two lines of the description, so it says the step
 * first, in under 100 characters.
 *
 * A card is read with no session (a crawler, or the person's phone before
 * any sign-in) and kept by the chat app, so it names nothing of anyone's
 * account. Nor does it repeat what the link carries: a link is anyone's to
 * write, and its words would then appear on our card. Only an app id is
 * read, and only as a question to the app catalogue, whose own name for
 * the app is drawn.
 */
export interface LinkPreview {
  title: string;
  description: string;
}

/** `/claim#<token>` from an agent, and `/claim` alone from the claim mail. */
export const CLAIM_PREVIEW: LinkPreview = {
  title: "Approve your agent",
  description:
    "Check that the code matches the one your agent gave you, then approve it.",
};

/** `/approve/<vault>/<session>`: a call the gateway holds for a person. */
export const APPROVE_PREVIEW: LinkPreview = {
  title: "Approve a request",
  description:
    "Your agent is waiting for you. See what it wants to do, then approve or deny it.",
};

/** `/authorize/<request>`: where a chat app sends its person to let it
 *  use a vault. */
export const AUTHORIZE_PREVIEW: LinkPreview = {
  title: "Connect a chat app",
  description:
    "A chat app asks to use one of your vaults. See what it asks for, then approve or deny it.",
};

/** `/auth/cli?code=<code>`: what `onecli login` opens or prints. */
export const CLI_SIGN_IN_PREVIEW: LinkPreview = {
  title: "Sign in a device",
  description:
    "Check that the code matches the one in your terminal, then sign that computer in.",
};

/** `/join?token=<token>`: the link that asks a person into an organization. */
export const JOIN_PREVIEW: LinkPreview = {
  title: "Join an organization",
  description:
    "You are invited to an organization on OneCLI. Sign in to join it.",
};

/** `/auth/reset-password?token=<token>`: the reset mail's link. */
export const RESET_PASSWORD_PREVIEW: LinkPreview = {
  title: "Choose a new password",
  description: "Set a new password for your OneCLI account.",
};

export const FORGOT_PASSWORD_PREVIEW: LinkPreview = {
  title: "Reset your password",
  description: "Get an email with a link to set a new password.",
};

/** An app's own connect window (`/app-connect/<app>`), by the app's name. */
export const appConnectPreview = (appName: string | null): LinkPreview => {
  const app = appName ?? "an app";
  return {
    title: `Connect ${app}`,
    description: `Connect ${app} here, and your agents never see your keys.`,
  };
};

/** The catalogue's name for an app id, or null for an id it does not have. */
const catalogueName = (appId: string): string | null =>
  getApp(appId)?.name ?? null;

/** A link that adds to a vault: an app, or a key for a host it leaves out.
 *  Any other ask is the general connect. */
const connectPreview = (ask: VaultLinkAsk): LinkPreview => {
  if (ask.kind === "add_host")
    return {
      title: "Add a key",
      description:
        "Your agent asked for a key to an API. Add it here, and it never sees the key.",
    };
  const app = ask.kind === "add_app" ? catalogueName(ask.app) : null;
  return {
    title: `Connect ${app ?? "an app"}`,
    description: `Your agent asked to use ${app ?? "an app"}. Connect it here, and it never sees your keys.`,
  };
};

/**
 * The short link `/v/<vault>`, by what its query asks (`readVaultLink`,
 * the same reading the page's forwarder makes in the browser). An ask
 * that does not read as one is the vault's.
 */
export const vaultLinkPreview = (ask: VaultLinkAsk): LinkPreview => {
  switch (ask.kind) {
    case "add_app":
      // The organization is the link's: the card never names it.
      return ask.orgAccess !== null
        ? {
            title: "GitHub organization access",
            description:
              "A GitHub organization refused your agent. Follow the steps to let OneCLI in.",
          }
        : connectPreview(ask);
    case "add_host":
      return connectPreview(ask);
    case "session":
      return {
        title: "Review your agent's session",
        description:
          "Your agent needs a change to its session. Add a service, or review what it may do.",
      };
    case "service":
      return {
        title: "Review a service",
        description:
          "Your agent could not use a service. Set what it may do, or enter the key again.",
      };
    case "reconnect":
      return {
        title: "Reconnect an account",
        description:
          "An account your agent uses has expired. Sign in to it again to keep it working.",
      };
    case "overview":
      return {
        title: "Open your vault",
        description:
          "See the services, agent sessions and activity of this vault.",
      };
  }
};

/** A page's query as Next hands it to `generateMetadata`. */
export type PageQuery = Record<string, string | string[] | undefined>;

/** `query` as the browser reads it: `get` answers a key's first value. */
const searchParamsOf = (query: PageQuery): URLSearchParams => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    for (const one of [value ?? []].flat()) params.append(key, one);
  return params;
};

/** The metadata of the short link `/v/<vault>`, by its query. */
export const vaultLinkMetadata = (query: PageQuery): Metadata =>
  vaultLinkPreview(readVaultLink(searchParamsOf(query)));

/**
 * The metadata of the vault's full-page connect
 * (`/o/<org>/v/<vault>/connect`), where a short link's connect lands. It
 * shows only a connect, so any other ask is the general one.
 */
export const vaultConnectMetadata = (query: PageQuery): Metadata =>
  connectPreview(readVaultLink(searchParamsOf(query)));
