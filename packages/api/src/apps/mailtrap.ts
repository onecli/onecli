import type { AppDefinition } from "./types";

export const mailtrap: AppDefinition = {
  id: "mailtrap",
  name: "Mailtrap",
  apiDocsUrl: "https://docs.mailtrap.io/developers",
  icon: "/icons/mailtrap.svg",
  darkIcon: "/icons/mailtrap-light.svg",
  description: "Capture test email in a sandbox and send live email.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiKey",
        label: "API token",
        description:
          "Use a token scoped to your sandbox for testing or to a sending domain for live delivery.",
        placeholder: "Enter Mailtrap API token",
        secret: true,
        helpUrl: "https://mailtrap.io/settings/api-tokens",
        helpLabel: "Create an API token in Mailtrap",
      },
    ],
  },
  labelHint: 'e.g. "development sandbox", "transactional email"',
};
