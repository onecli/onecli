import type { AppDefinition } from "./types";
import {
  GOOGLE_SCOPE,
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  googleConfigFields,
  googleEnvDefaults,
} from "./oauth/google";

export const googleCalendar: AppDefinition = {
  id: "google-calendar",
  setupGuideUrl: "https://onecli.sh/docs/integrations/google-calendar",
  name: "Google Calendar",
  icon: "/icons/google-calendar.svg",
  apiDocsUrl:
    "https://developers.google.com/workspace/calendar/api/v3/reference",
  description: "Read, create, and manage calendar events.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "profile",
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
    permissions: [
      {
        scope: "https://www.googleapis.com/auth/calendar.readonly",
        name: "Read calendars",
        description: "View calendars and events",
        access: "read",
      },
      {
        scope: "https://www.googleapis.com/auth/calendar.events",
        name: "Manage events",
        description: "Create, edit, and delete events on your calendars",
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
    // The events permission reads events too, but not the list of calendars
    // nor a calendar itself.
    toolScopes: {
      read: [`${GOOGLE_SCOPE}calendar.readonly`],
      write: [`${GOOGLE_SCOPE}calendar.events`],
      tools: {
        list_events: [
          `${GOOGLE_SCOPE}calendar.readonly`,
          `${GOOGLE_SCOPE}calendar.events`,
        ],
        get_event: [
          `${GOOGLE_SCOPE}calendar.readonly`,
          `${GOOGLE_SCOPE}calendar.events`,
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
