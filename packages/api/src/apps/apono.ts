import type { AppDefinition } from "./types";

export const apono: AppDefinition = {
  id: "apono",
  name: "Apono",
  icon: "/icons/apono.svg",
  description: "Review available access and your access request history.",
  apiDocsUrl:
    "https://docs.apono.io/api-reference/end-user/access-sessions/available-access.md",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiKey",
        label: "End-user API token",
        description:
          "Generate a personal token in the Apono User Portal. End-user API tokens must be enabled for your organization.",
        placeholder: "Apono end-user API token",
        secret: true,
        helpUrl: "https://portal.apono.io/api-tokens",
        helpLabel: "Create an end-user token",
      },
    ],
  },
  labelHint: 'e.g. "work", "production"',
};
