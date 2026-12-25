import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getApp } from "@onecli/api/apps/registry";
import { describeScopes } from "@onecli/api/apps/missing-permissions";
import { checkAppConfigExists } from "@/lib/server/app-config";
import { appConnectPreview } from "@/lib/link-previews";
import { ConnectFlow } from "../_components/connect-flow";
import { ConnectLayout } from "../_components/connect-layout";
import { ConnectUpdated } from "../_components/connect-updated";
import { McpServerFlow } from "../_components/mcp-server-flow";

/** The app that stands for any remote MCP server. */
const REMOTE_MCP = "remote-mcp";

interface Props {
  params: Promise<{ provider: string }>;
  searchParams: Promise<{
    status?: string;
    message?: string;
    connectionId?: string;
    /** The freshly-created connection (the callback's success redirect) —
     * distinct from `connectionId`, which means "re-authenticate". */
    connected?: string;
    /** `api_key`: the connection was made with a pasted key, so an app
     *  that also signs in opens on its key form. */
    method?: string;
    /** The vault the connect is for. */
    vaultId?: string;
    orgId?: string;
    /** The organization whose settings hold this app's OAuth app, for a
     * full-page connect (an agent's link). Only ever a link target: it does
     * not make the connection an organization's. */
    settingsOrg?: string;
    /** Space-joined scopes the user didn't grant (the OAuth callback's
     * success redirect, beside the `connectionId` a retry re-authenticates).
     * Resolved to the app's own permission names, so only scopes the app
     * requests and describes are ever shown. */
    missing?: string;
    /** `now`: a link the person opened to connect just this app. */
    start?: string;
  }>;
}

export const generateMetadata = async ({
  params,
}: Pick<Props, "params">): Promise<Metadata> => {
  const app = getApp((await params).provider);
  return appConnectPreview(app?.name ?? null);
};

export default async function ConnectPage({ params, searchParams }: Props) {
  const { provider } = await params;
  const {
    status,
    message,
    connectionId,
    connected,
    method,
    vaultId,
    orgId,
    settingsOrg,
    missing,
    start,
  } = await searchParams;

  const app = getApp(provider);
  if (!app) notFound();

  if (status === "updated") {
    return (
      <ConnectLayout
        appName={app.name}
        appIcon={app.icon}
        appDarkIcon={app.darkIcon}
        variant="success"
      >
        <ConnectUpdated appName={app.name} />
      </ConnectLayout>
    );
  }

  // A remote MCP server starts from its URL, not from a sign-in OneCLI
  // already knows. Connecting one again skips the form: the service says
  // which server it is.
  const remoteMcp = provider === REMOTE_MCP;
  if (remoteMcp && status !== "success" && !connectionId) {
    return (
      <McpServerFlow
        app={{
          id: app.id,
          name: app.name,
          icon: app.icon,
          darkIcon: app.darkIcon,
        }}
        errorMessage={status === "error" ? message : undefined}
        vaultId={vaultId}
      />
    );
  }

  const missingScopes = new Set((missing ?? "").split(" "));
  const missingPermissions = describeScopes(provider, (scope) =>
    missingScopes.has(scope),
  );

  // Check if platform defaults are available (server-only env var check)
  let hasEnvDefaults = false;
  if (app.configurable) {
    const defaults = Object.values(app.configurable.envDefaults ?? {});
    hasEnvDefaults =
      defaults.length > 0 && defaults.every((envVar) => !!process.env[envVar]);
  }

  // Check if user has custom AppConfig (org-scoped when the popup carries an
  // orgId — the org connect flow resolves org-level credentials).
  let hasAppConfig = false;
  try {
    hasAppConfig = await checkAppConfigExists(provider, orgId);
  } catch {
    // Auth may not be resolved; treat as false
  }

  // An app may offer an API-key alternate alongside its primary OAuth flow.
  const apiKeyMethod = app.additionalMethods?.find((m) => m.type === "api_key");
  const apiKeyFields =
    apiKeyMethod && apiKeyMethod.type === "api_key"
      ? apiKeyMethod.fields
      : undefined;

  return (
    <ConnectFlow
      app={{
        id: app.id,
        name: app.name,
        icon: app.icon,
        darkIcon: app.darkIcon,
        connectionType: app.connectionMethod.type,
        database: app.database,
        labelHint: app.labelHint,
        connectNote: app.connectNote,
        setupGuideUrl: app.setupGuideUrl,
        fields:
          app.connectionMethod.type === "api_key" ||
          app.connectionMethod.type === "credentials_import"
            ? app.connectionMethod.fields
            : undefined,
        fileImport:
          app.connectionMethod.type === "credentials_import"
            ? app.connectionMethod.fileImport
            : undefined,
        apiKeyFields,
        accessLevels:
          app.connectionMethod.type === "oauth"
            ? app.connectionMethod.accessLevels
            : undefined,
      }}
      hasDefaults={remoteMcp || hasEnvDefaults || hasAppConfig}
      status={status === "success" || status === "error" ? status : undefined}
      errorMessage={message}
      connectionId={connectionId}
      connectedId={connected}
      startWithApiKey={method === "api_key"}
      vaultId={vaultId}
      orgId={orgId}
      settingsOrgId={settingsOrg ?? orgId}
      missingPermissions={missingPermissions}
      startNow={start === "now"}
    />
  );
}
