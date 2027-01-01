import { describe, expect, it } from "vitest";
import { getAppPermissionDefinitions } from ".";
import { getApps } from "../registry";
import { allGroupTools, type AppPermissionDefinition } from "./types";
import { evaluateNew } from "../../services/policy-translation/evaluator";
import { permissionStack } from "../../testing/permission-stack";

// A catalog marked `unlistedReads: "allow"` makes a claim about the
// provider's API: no GET the connection's credential reaches, outside the
// read tools, returns a credential or secret, runs code, or changes state.
// This file holds the evidence for each claim, and fails when a catalog is
// marked without it. The mark sets no default: a new app starts with
// everything allowed, these GETs too (`appDefaultWrite`).
//
// Every request below is a vendor-documented GET that returns a secret, runs
// code or changes state. What is proven here is that no read TOOL of its
// catalog covers it, so the service's own level decides it: on a stack this
// file builds (every read tool at allow, the service's own level at ask),
// the real evaluator holds each one for approval. That is not what a new
// service does by itself. It catches a read tool broad enough to swallow
// one (a raw `/projects/*` prefix covering `/projects/{id}/variables`).
//
// GitHub is the one opted-in catalog with such a GET: its secret scanning
// alerts return the leaked secret, under `get_repo`'s `/repos/*/*` itself.
// The gateway holds them whatever the permissions allow, so they are pinned there
// (`apps/gateway/crates/policy-engine/src/secret_reads.rs` and the
// `grant-other-reads-writes` gateway e2e), not by this evaluator.

/** A GET no read tool may cover, and the doc that says why. */
interface SensitiveRead {
  host: string;
  path: string;
  why: string;
}

const SENSITIVE_READS: Record<string, SensitiveRead[]> = {
  twilio: [
    {
      host: "api.twilio.com",
      path: "/2010-04-01/Accounts/ACaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json",
      why: "returns the account's auth_token",
    },
  ],
  salesforce: [
    {
      host: "acme.my.salesforce.com",
      path: "/services/data/v66.0/tooling/executeAnonymous/?anonymousBody=System.debug(1)%3B",
      why: "runs Apex (Tooling API executeAnonymous)",
    },
    {
      host: "acme.my.salesforce.com",
      path: "/services/data/v36.0/tooling/runTestsAsynchronous/?classids=01p000000000001",
      why: "runs Apex tests (Tooling API, versions up to 36.0)",
    },
  ],
  cloudflare: [
    {
      host: "api.cloudflare.com",
      path: "/client/v4/accounts/a1/cfd_tunnel/t1/token",
      why: "returns the tunnel token that runs the tunnel",
    },
  ],
  datadog: [
    {
      host: "api.datadoghq.com",
      path: "/api/v2/api_keys/k1",
      why: "returns the API key value (attributes.key)",
    },
  ],
  vercel: [
    {
      host: "api.vercel.com",
      path: "/v1/projects/p1/env/e1",
      why: "returns the decrypted value of an environment variable",
    },
    {
      host: "api.vercel.com",
      path: "/v9/projects/p1/env",
      why: "lists environment variables (under the project tool's old prefix)",
    },
  ],
  gitlab: [
    {
      host: "gitlab.com",
      path: "/api/v4/projects/1/variables",
      why: "returns CI/CD variable values",
    },
    {
      host: "gitlab.com",
      path: "/api/v4/projects/1/triggers",
      why: "returns pipeline trigger tokens",
    },
    {
      host: "gitlab.com",
      path: "/api/v4/groups/1/variables",
      why: "returns group CI/CD variable values",
    },
  ],
  bitbucket: [
    {
      host: "api.bitbucket.org",
      path: "/2.0/repositories/acme/web/pipelines_config/variables",
      why: "returns repository Pipelines variables (unsecured values in clear)",
    },
    {
      host: "api.bitbucket.org",
      path: "/2.0/repositories/acme/web/deployments_config/environments/%7Be1%7D/variables",
      why: "returns deployment environment variables (unsecured values in clear)",
    },
    {
      host: "api.bitbucket.org",
      path: "/2.0/workspaces/acme/pipelines-config/variables",
      why: "returns workspace Pipelines variables (unsecured values in clear)",
    },
    {
      host: "api.bitbucket.org",
      path: "/2.0/repositories/acme/web/deploy-keys",
      why: "lists the repository's deploy keys",
    },
    {
      host: "api.bitbucket.org",
      path: "/2.0/repositories/acme/web/hooks",
      why: "lists webhooks, whose target URLs can embed credentials",
    },
  ],
  supabase: [
    {
      host: "api.supabase.com",
      path: "/v1/projects/abc/api-keys?reveal=true",
      why: "returns the project's API keys",
    },
  ],
  sentry: [
    {
      host: "acme.sentry.io",
      path: "/api/0/projects/acme/web/keys/",
      why: "returns client keys, secret and DSN included",
    },
    {
      host: "acme.sentry.io",
      path: "/api/0/projects/acme/web/hooks/",
      why: "returns service hooks, signing secret included",
    },
  ],
  resend: [
    {
      host: "api.resend.com",
      path: "/webhooks/w1",
      why: "returns the webhook's signing_secret",
    },
  ],
  flyio: [
    {
      host: "api.machines.dev",
      path: "/v1/apps/app1/secrets?show_secrets=true",
      why: "returns the app's secret values",
    },
  ],
  posthog: [
    {
      host: "us.posthog.com",
      path: "/api/organizations/o1/projects/1/",
      why: "returns the project with its secret_api_token",
    },
  ],
  pagerduty: [
    {
      host: "api.pagerduty.com",
      path: "/event_orchestrations/eo1/integrations/i1",
      why: "returns the integration's routing_key (Events API ingest key)",
    },
  ],
  coralogix: [
    {
      host: "api.eu1.coralogix.com",
      path: "/mgmt/openapi/5/aaa/send-data-keys/v3",
      why: "returns Send-Your-Data API key values",
    },
  ],
  onyx: [
    {
      host: "cloud.onyx.app",
      path: "/api/manage/credential/1",
      why: "returns a connector credential's credential_json",
    },
  ],
  "zoho-crm": [
    {
      host: "www.zohoapis.com",
      path: "/crm/v8/settings/variables",
      why: "returns CRM variables, documented as API authentication parameters",
    },
  ],
  "microsoft-word": [
    {
      host: "graph.microsoft.com",
      path: "/v1.0/shares/u!aHR0cHM6Ly9leGFtcGxlLmNvbQ",
      why: "grants durable access (Prefer: redeemSharingLink)",
    },
  ],
  youtube: [
    {
      host: "www.googleapis.com",
      path: "/youtube/v3/liveStreams?part=cdn&mine=true",
      why: "returns the stream key (cdn.ingestionInfo.streamName)",
    },
  ],
  "vertex-ai": [
    {
      host: "us-central1-aiplatform.googleapis.com",
      path: "/v1/projects/p1/locations/us-central1/datasets/d1/datasetVersions/v1:restore",
      why: "restores a dataset version (datasetVersions.restore)",
    },
  ],
  zendesk: [
    {
      host: "acme.zendesk.com",
      path: "/api/v2/webhooks/01GZ/signing_secret",
      why: "returns the webhook's signing secret (Show Webhook Signing Secret)",
    },
    {
      host: "acme.zendesk.com",
      path: "/api/v2/oauth/tokens.json?all=true",
      why: "lists every OAuth token in the account (List Tokens, all=true)",
    },
  ],
  heyreach: [
    {
      host: "api.heyreach.io",
      path: "/api/public/li_account/GetAccountProxy/123",
      why: "returns a custom proxy's username and password (GetAccountProxy)",
    },
    {
      host: "api.heyreach.io",
      path: "/api/public/management/organizations/api-keys/workspaces/5421",
      why: "returns the workspace's API and integration keys (GetWorkspaceApiKeys)",
    },
    {
      host: "api.heyreach.io",
      path: "/api/public/webhooks/GetWebhookById?webhookId=1&includeCustomHeaders=true",
      why: "returns the custom headers a webhook sends (Get Webhook By Id)",
    },
  ],
  "context-dev": [
    {
      host: "api.context.dev",
      path: "/v1/monitors/mon_1",
      why: "returns the monitor's webhook signing secret (webhook.secret)",
    },
    {
      host: "api.context.dev",
      path: "/v1/monitors",
      why: "lists monitors, each with its webhook signing secret",
    },
  ],
  clickup: [
    {
      host: "api.clickup.com",
      path: "/api/v2/team/1/webhook",
      why: "returns webhooks, including their HMAC signing secrets",
    },
  ],
};

/** Catalogs left unmarked with no SENSITIVE_READS case, each with the
 * reason. Every other catalog is marked, so a new catalog has to land in
 * one list or the other on purpose. */
const HELD = new Set([
  ...Object.keys(SENSITIVE_READS),
  // Query-protocol services run any Action, deletes included, as a GET.
  "aws",
  "aws-role",
  // Its read wildcard (`read_all`, GET on /v1/* and /v2/*) already covers
  // every Stripe GET, so the catch-all only decides a request the catalog
  // never claimed. Holding it keeps that a deliberate choice for an API
  // that moves money, not an inherited one.
  "stripe",
  // `unlisted: "block"`: the database front door judges every statement as
  // one of the catalog's three requests, so no unlisted request exists.
  "postgres",
]);

const PROFILE = "profile-1";
const CONNECTION = "conn-1";

/** A vault that allows every read tool of the app and holds the rest: one
 * allow row per read tool, then the service's own level at ask. */
const readsAllowedStack = (def: AppPermissionDefinition) =>
  permissionStack(
    {
      service: "ask",
      tools: def.groups
        .filter((group) => group.category === "read")
        .flatMap((group) => allGroupTools(group))
        .map((tool) => ({ tool: tool.id, level: "allow" as const })),
    },
    { profileId: PROFILE, connectionId: CONNECTION, provider: def.provider },
  );

describe("the unlistedReads mark: one per audited catalog", () => {
  const definitions = getAppPermissionDefinitions();

  it("every catalog is either marked or left unmarked on purpose", () => {
    for (const def of definitions) {
      expect(def.unlistedReads, def.provider).toBe(
        HELD.has(def.provider) ? undefined : "allow",
      );
    }
  });

  it("no catalog marked unlisted: block is marked", () => {
    for (const def of definitions.filter((d) => d.unlisted === "block")) {
      expect(def.unlistedReads, def.provider).toBeUndefined();
    }
  });

  // The two marks go together: a catalog whose tools are every request is
  // one with nothing outside them.
  it("every catalog marked exhaustive is marked unlisted: block", () => {
    const exhaustive = definitions.filter((d) => d.exhaustive);
    expect(exhaustive.map((d) => d.provider)).toContain("postgres");
    for (const def of exhaustive) {
      expect(def.unlisted, def.provider).toBe("block");
    }
  });

  // A database's Read and Write marks in the dashboard leave its own level
  // out, on the word of this.
  it("every database app's catalog is marked exhaustive", () => {
    const databases = getApps().filter((app) => app.database);
    expect(databases.map((app) => app.id)).toContain("postgres");
    for (const app of databases) {
      const def = definitions.find((d) => d.provider === app.id);
      expect(def?.exhaustive, app.id).toBe(true);
    }
  });

  it.each(
    Object.entries(SENSITIVE_READS).flatMap(([provider, reads]) =>
      reads.map((read) => [provider, read.why, read] as const),
    ),
  )(
    "%s: no read tool covers a GET that %s, so it is held only when the service's own level is ask",
    (provider, _why, read) => {
      const def = definitions.find((d) => d.provider === provider);
      if (!def) throw new Error(`no catalog for ${provider}`);
      const decision = evaluateNew(readsAllowedStack(def), {
        host: read.host,
        path: read.path,
        method: "GET",
        profileId: PROFILE,
        hasInjections: true,
        isLlmHost: false,
        winningConnectionId: CONNECTION,
      });
      expect(decision).toMatchObject({
        action: "allow",
        requireApproval: true,
      });
    },
  );
});
