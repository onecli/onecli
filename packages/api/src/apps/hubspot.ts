import type { AnyOf } from "./tool-scopes";
import type { AppDefinition } from "./types";

const REQUIRED_SCOPES = [
  "oauth",
  "crm.objects.contacts.read",
  "crm.objects.companies.read",
  "crm.objects.deals.read",
  "crm.objects.owners.read",
  "tickets",
];

/**
 * The optional scopes a tool depends on: the person can untick each one on
 * HubSpot's screen, and the tools that change those records then fail. No
 * tool depends on another optional scope alone, so a grant without those
 * lacks nothing a person would notice.
 */
const OPTIONAL_WRITE_SCOPES = [
  "crm.objects.contacts.write",
  "crm.objects.companies.write",
  "crm.objects.deals.write",
];

const OPTIONAL_SCOPES = [
  ...OPTIONAL_WRITE_SCOPES,
  "crm.objects.line_items.read",
  "crm.objects.quotes.read",
  "crm.lists.read",
  "crm.schemas.contacts.read",
  "crm.schemas.companies.read",
  "crm.schemas.deals.read",
];

// HubSpot says of the companies permission that changes them that it views
// them too. It says so of no other.
const COMPANIES: AnyOf = [
  "crm.objects.companies.read",
  "crm.objects.companies.write",
];
/** Any permission that views a kind of record. */
const VIEWS: AnyOf = [
  "crm.objects.contacts.read",
  ...COMPANIES,
  "crm.objects.deals.read",
  "tickets",
  "crm.objects.tickets.read",
  "crm.objects.line_items.read",
  "crm.objects.quotes.read",
];
/** Any permission that changes a kind of record. */
const CHANGES: AnyOf = [
  ...OPTIONAL_WRITE_SCOPES,
  "tickets",
  "crm.objects.tickets.write",
];

export const hubspot: AppDefinition = {
  id: "hubspot",
  setupGuideUrl: "https://onecli.sh/docs/integrations/hubspot",
  name: "HubSpot",
  icon: "/icons/hubspot.svg",
  apiDocsUrl:
    "https://developers.hubspot.com/docs/api-reference/latest/overview",
  description: "CRM contacts, companies, deals, and tickets.",
  connectionMethod: {
    type: "oauth",
    defaultScopes: REQUIRED_SCOPES,
    expectedScopes: OPTIONAL_WRITE_SCOPES,
    permissions: [
      {
        scope: "crm.objects.contacts.read",
        name: "Read contacts",
        description: "View contact records and properties",
        access: "read",
      },
      {
        scope: "crm.objects.contacts.write",
        name: "Write contacts",
        description: "Create and update contact records",
        access: "write",
      },
      {
        scope: "crm.objects.companies.read",
        name: "Read companies",
        description: "View company records and properties",
        access: "read",
      },
      {
        scope: "crm.objects.companies.write",
        name: "Write companies",
        description: "Create and update company records",
        access: "write",
      },
      {
        scope: "crm.objects.deals.read",
        name: "Read deals",
        description: "View deal records and pipeline stages",
        access: "read",
      },
      {
        scope: "crm.objects.deals.write",
        name: "Write deals",
        description: "Create and update deal records",
        access: "write",
      },
      {
        scope: "tickets",
        name: "Tickets",
        description: "View ticket records and properties",
        access: "read",
      },
      {
        scope: "tickets",
        name: "Tickets",
        description: "Create and update ticket records",
        access: "write",
      },
      {
        scope: "crm.objects.owners.read",
        name: "Owners",
        description: "View record owners and assignments",
        access: "read",
      },
      {
        scope: "crm.objects.line_items.read",
        name: "Line items",
        description: "View line item records",
        access: "read",
      },
      {
        scope: "crm.objects.quotes.read",
        name: "Quotes",
        description: "View quote records",
        access: "read",
      },
      {
        scope: "crm.lists.read",
        name: "Lists",
        description: "View contact lists",
        access: "read",
      },
      {
        scope: "crm.schemas.contacts.read",
        name: "Contact schema",
        description: "View contact property definitions",
        access: "read",
      },
      {
        scope: "crm.schemas.companies.read",
        name: "Company schema",
        description: "View company property definitions",
        access: "read",
      },
      {
        scope: "crm.schemas.deals.read",
        name: "Deal schema",
        description: "View deal property definitions",
        access: "read",
      },
    ],
    // One permission per kind of record, to view it or to change it, and
    // the three that change records are optional on HubSpot's screen.
    // Tickets are one permission for both, under its old name or the two new
    // ones. A search and an association are over any kind of record, and
    // HubSpot's reference names no single permission for them: they stay
    // while the connection can view, or change, any kind.
    toolScopes: {
      tools: {
        list_contacts: ["crm.objects.contacts.read"],
        get_contact: ["crm.objects.contacts.read"],
        create_contact: ["crm.objects.contacts.write"],
        update_contact: ["crm.objects.contacts.write"],
        list_companies: COMPANIES,
        get_company: COMPANIES,
        create_company: ["crm.objects.companies.write"],
        update_company: ["crm.objects.companies.write"],
        list_deals: ["crm.objects.deals.read"],
        get_deal: ["crm.objects.deals.read"],
        create_deal: ["crm.objects.deals.write"],
        update_deal: ["crm.objects.deals.write"],
        list_tickets: ["tickets", "crm.objects.tickets.read"],
        get_ticket: ["tickets", "crm.objects.tickets.read"],
        create_ticket: ["tickets", "crm.objects.tickets.write"],
        update_ticket: ["tickets", "crm.objects.tickets.write"],
        list_owners: ["crm.objects.owners.read"],
        search_crm: VIEWS,
        list_associations: VIEWS,
        create_association: CHANGES,
        delete_association: CHANGES,
      },
    },
    buildAuthUrl: ({ appCredentials, redirectUri, scopes, state }) => {
      if (!appCredentials.clientId) {
        throw new Error("HubSpot OAuth client ID not configured");
      }
      const url = new URL("https://app.hubspot.com/oauth/authorize");
      url.searchParams.set("client_id", appCredentials.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", scopes.join(" "));
      url.searchParams.set("state", state);
      url.searchParams.set("optional_scope", OPTIONAL_SCOPES.join(" "));
      return url.toString();
    },
    exchangeCode: async ({ appCredentials, callbackParams, redirectUri }) => {
      if (callbackParams.error) {
        throw new Error(
          `HubSpot authorization error: ${callbackParams.error} (${callbackParams.error_description ?? "no description"})`,
        );
      }

      if (!callbackParams.code) {
        throw new Error("HubSpot callback missing authorization code");
      }
      if (!appCredentials.clientId || !appCredentials.clientSecret) {
        throw new Error("HubSpot OAuth credentials not configured");
      }

      const tokenRes = await fetch(
        "https://api.hubapi.com/oauth/2026-03/token",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: appCredentials.clientId,
            client_secret: appCredentials.clientSecret,
            redirect_uri: redirectUri,
            code: callbackParams.code,
          }),
        },
      );

      if (!tokenRes.ok) {
        const errorBody = await tokenRes.text();
        throw new Error(
          `HubSpot token exchange failed: ${tokenRes.status} ${tokenRes.statusText} (${errorBody})`,
        );
      }

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        hub_id?: number;
        scopes?: string[];
        error?: string;
        message?: string;
      };

      if (tokenData.error || !tokenData.access_token) {
        throw new Error(
          tokenData.message ?? "Failed to exchange code for token",
        );
      }

      const expiresAt = tokenData.expires_in
        ? Math.floor(Date.now() / 1000) + tokenData.expires_in
        : undefined;

      const credentials: Record<string, unknown> = {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token,
        token_type: tokenData.token_type,
        expires_at: expiresAt,
      };

      const scopes = tokenData.scopes ?? [];

      const metadata: Record<string, unknown> = {
        hubId: tokenData.hub_id,
      };

      try {
        const introspectRes = await fetch(
          "https://api.hubapi.com/oauth/2026-03/token/introspect",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: appCredentials.clientId,
              client_secret: appCredentials.clientSecret,
              token: tokenData.access_token,
              token_type_hint: "access_token",
            }),
          },
        );
        if (introspectRes.ok) {
          const info = (await introspectRes.json()) as {
            user?: string;
            user_id?: number;
            hub_domain?: string;
            hub_id?: number;
          };
          if (info.user) metadata.username = info.user;
          if (info.hub_domain) {
            metadata.name = info.hub_domain;
            metadata.workspaceName = info.hub_domain;
          }
        }
      } catch {
        // Token introspection failed — continue without metadata
      }

      return { credentials, scopes, metadata };
    },
  },
  configurable: {
    fields: [
      {
        name: "clientId",
        label: "Client ID",
        placeholder: "your-hubspot-app-client-id",
      },
      {
        name: "clientSecret",
        label: "Client Secret",
        placeholder: "your-hubspot-app-client-secret",
        secret: true,
      },
    ],
    envDefaults: {
      clientId: "HUBSPOT_CLIENT_ID",
      clientSecret: "HUBSPOT_CLIENT_SECRET",
    },
  },
};
