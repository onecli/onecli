import type { AppDefinition } from "./types";
import {
  GOOGLE_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  googleConfigFields,
  googleEnvDefaults,
} from "./oauth/google";

export const gmail: AppDefinition = {
  id: "gmail",
  setupGuideUrl: "https://onecli.sh/docs/integrations/gmail",
  name: "Gmail",
  icon: "/icons/gmail.svg",
  apiDocsUrl:
    "https://developers.google.com/workspace/gmail/api/reference/rest",
  description: "Read, compose, and send emails via Gmail.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    permissions: [
      {
        scope: "https://www.googleapis.com/auth/gmail.readonly",
        name: "Read emails",
        description: "View your email messages and settings",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/gmail.modify",
        name: "Manage emails",
        description: "Read, draft, and organize email and labels",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/gmail.send",
        name: "Send emails",
        description: "Send email on your behalf",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/userinfo.email",
        name: "Email address",
        description: "View your email address",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/userinfo.profile",
        name: "Profile",
        description: "Name and profile picture",
        access: "read",
      },
    ],
    // "Send emails" sends and nothing else, so a connection that holds only
    // that cannot read a message or change a label. `delete_message` and
    // `batch_delete_messages` need a scope that is not asked for
    // (`mail.google.com`), so Google refuses them whatever was given. They
    // follow the other writes, and are not hidden for good behind a button
    // that cannot help.
    toolScopes: {
      read: [`${GOOGLE_SCOPE}gmail.readonly`, `${GOOGLE_SCOPE}gmail.modify`],
      write: [`${GOOGLE_SCOPE}gmail.modify`],
      tools: {
        send_email: [
          `${GOOGLE_SCOPE}gmail.modify`,
          `${GOOGLE_SCOPE}gmail.send`,
        ],
      },
    },
    buildAuthUrl: buildGoogleAuthUrl,
    exchangeCode: exchangeGoogleCode,
  },
  configurable: {
    fields: googleConfigFields,
    group: "google",
    envDefaults: googleEnvDefaults,
  },
};
