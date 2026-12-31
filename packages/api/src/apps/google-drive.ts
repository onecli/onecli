import type { AppDefinition } from "./types";
import {
  GOOGLE_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  googleConfigFields,
  googleEnvDefaults,
} from "./oauth/google";

export const googleDrive: AppDefinition = {
  id: "google-drive",
  setupGuideUrl: "https://onecli.sh/docs/integrations/google-drive",
  name: "Google Drive",
  icon: "/icons/google-drive.svg",
  apiDocsUrl:
    "https://developers.google.com/workspace/drive/api/reference/rest/v3",
  description: "Read, create, and manage files and folders.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ],
    permissions: [
      {
        scope: "https://www.googleapis.com/auth/drive.readonly",
        name: "Read files",
        description: "View and download all your Drive files",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/drive.file",
        name: "Manage app files",
        description: "Create and edit files opened or created by OneCLI",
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
    // Either permission reads (the app's own files, or all of them). Only
    // the app-files one writes.
    toolScopes: {
      read: [`${GOOGLE_SCOPE}drive.readonly`, `${GOOGLE_SCOPE}drive.file`],
      write: [`${GOOGLE_SCOPE}drive.file`],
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
