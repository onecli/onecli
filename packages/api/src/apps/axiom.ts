import type { AppDefinition } from "./types";

export const axiom: AppDefinition = {
  id: "axiom",
  name: "Axiom",
  apiDocsUrl: "https://axiom.co/docs/restapi/introduction",
  icon: "/icons/axiom.svg",
  darkIcon: "/icons/axiom-light.svg",
  description:
    "Explore datasets, query logs and traces, and investigate incidents.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiKey",
        label: "API token",
        description:
          "For investigations, create an advanced API token with query access to the datasets you want to inspect.",
        placeholder: "Enter Axiom API token",
        secret: true,
        helpUrl:
          "https://axiom.co/docs/reference/tokens#create-advanced-api-token",
        helpLabel: "How to create an advanced API token",
      },
    ],
  },
  labelHint: 'e.g. "production logs", "incident response"',
};
