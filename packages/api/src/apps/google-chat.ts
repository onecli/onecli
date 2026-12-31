import type { AnyOf } from "./tool-scopes";
import type { AppDefinition } from "./types";
import {
  GOOGLE_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  googleConfigFields,
} from "./oauth/google";

/** A kind of thing in Chat is read with either of its pair of permissions,
 *  and changed with the one that is not read-only. */
const view = (kind: string): AnyOf => [
  `${GOOGLE_SCOPE}chat.${kind}`,
  `${GOOGLE_SCOPE}chat.${kind}.readonly`,
];
const change = (kind: string): AnyOf => [`${GOOGLE_SCOPE}chat.${kind}`];

export const googleChat: AppDefinition = {
  id: "google-chat",
  setupGuideUrl: "https://onecli.sh/docs/integrations/google-chat",
  name: "Google Chat",
  apiDocsUrl: "https://developers.google.com/workspace/chat/api/reference/rest",
  icon: "/icons/google-chat.svg",
  description: "Send messages and manage spaces in Google Chat.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/chat.spaces",
      "https://www.googleapis.com/auth/chat.spaces.readonly",
      "https://www.googleapis.com/auth/chat.messages",
      "https://www.googleapis.com/auth/chat.messages.readonly",
      "https://www.googleapis.com/auth/chat.memberships",
      "https://www.googleapis.com/auth/chat.memberships.readonly",
    ],
    permissions: [
      {
        scope: "https://www.googleapis.com/auth/chat.spaces",
        name: "Manage spaces",
        description: "Create and manage Chat spaces",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/chat.spaces.readonly",
        name: "Read spaces",
        description: "View Chat spaces and their details",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/chat.messages",
        name: "Manage messages",
        description: "Send, edit, and delete messages in Chat",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/chat.messages.readonly",
        name: "Read messages",
        description: "View messages in Chat spaces",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/chat.memberships",
        name: "Manage memberships",
        description: "Add and remove members from Chat spaces",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/chat.memberships.readonly",
        name: "Read memberships",
        description: "View members of Chat spaces",
        access: "read",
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
    // Spaces, messages and memberships are three pairs of permissions, and
    // each tool needs its own pair's. `delete_space` needs a scope that is
    // not asked for (`chat.delete`), so Google refuses it whatever was
    // given. It follows the other writes, and is not hidden for good behind
    // a button that cannot help.
    toolScopes: {
      read: view("spaces"),
      write: change("spaces"),
      tools: {
        list_messages: view("messages"),
        get_message: view("messages"),
        create_message: change("messages"),
        update_message: change("messages"),
        delete_message: change("messages"),
        list_members: view("memberships"),
        get_member: view("memberships"),
        create_member: change("memberships"),
        delete_member: change("memberships"),
      },
    },
    buildAuthUrl: buildGoogleAuthUrl,
    exchangeCode: exchangeGoogleCode,
  },
  configurable: {
    fields: googleConfigFields,
    group: "google",
  },
};
