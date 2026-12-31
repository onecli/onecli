import type { AppDefinition } from "./types";
import {
  GOOGLE_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  googleConfigFields,
  googleEnvDefaults,
} from "./oauth/google";

export const youtube: AppDefinition = {
  id: "youtube",
  setupGuideUrl: "https://onecli.sh/docs/integrations/youtube",
  name: "YouTube",
  apiDocsUrl: "https://developers.google.com/youtube/v3/docs",
  icon: "/icons/youtube.svg",
  description: "Manage playlists, videos, and channel content on YouTube.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/youtube",
      "https://www.googleapis.com/auth/youtube.force-ssl",
    ],
    permissions: [
      {
        scope: "https://www.googleapis.com/auth/youtube.readonly",
        name: "View YouTube",
        description: "View your account, videos, and playlists",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/youtube",
        name: "Manage YouTube",
        description: "Create, edit, and delete playlists and videos",
        access: "write",
      },
      {
        scope: "https://www.googleapis.com/auth/youtube.force-ssl",
        name: "Manage comments",
        description: "View and manage comments and captions on videos",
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
    // Any of the three reads. Videos are changed with either of the two
    // that manage, and a comment only with the comments one.
    toolScopes: {
      read: [
        `${GOOGLE_SCOPE}youtube.readonly`,
        `${GOOGLE_SCOPE}youtube`,
        `${GOOGLE_SCOPE}youtube.force-ssl`,
      ],
      write: [`${GOOGLE_SCOPE}youtube`, `${GOOGLE_SCOPE}youtube.force-ssl`],
      tools: { insert_comment: [`${GOOGLE_SCOPE}youtube.force-ssl`] },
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
