import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getApp } from "@onecli/api/apps/registry";
import {
  describeScopes,
  setAtProvider,
} from "@onecli/api/apps/missing-permissions";
import { checkAppConfigExists } from "@/lib/server/app-config";
import { appConnectPreview } from "@/lib/link-previews";
import { ConnectFlow } from "../_components/connect-flow";
import { ConnectLayout } from "../_components/connect-layout";
import { ConnectUpdated } from "../_components/connect-updated";

interface Props {
  params: Promise<{ provider: string }>;
  searchParams: Promise<{
    status?: string;
    message?: string;
    /** `cancelled`: the person cancelled, or was refused, on the app's own
     *  consent screen. The failed screen then says nothing went wrong. */
    reason?: string;
    /** The account the connect is of, when it exists: the one to sign in
     *  again, and on a success the one that did. */
    connectionId?: string;
    /** The freshly-created connection (the callback's success redirect) —
     * distinct from `connectionId`, which was there before. */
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
    /** Scopes the connection lacks that are not reported missing, for an
     *  app whose sign-in asks for nothing: never shown as allowed. */
    unheld?: string;
    /** `1`: with what was granted, no agent can use the connection at all. */
    nothing?: string;
    /** `now`: a link the person opened to connect just this app. */
    start?: string;
    /** The agent session whose link opened the connect, before the app's
     *  sign-in and, with the account's id, after it. Only a question to the
     *  API. */
    session?: string;
    /** `1`: the connect is for one more account of the app. */
    another?: string;
    /** `1`, on a success: the person was adding an account and chose one
     *  the vault has (`connectionId`). Nothing was added. */
    same?: string;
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
    reason,
    connectionId,
    connected,
    method,
    vaultId,
    orgId,
    settingsOrg,
    missing,
    unheld,
    nothing,
    start,
    session,
    another,
    same,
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

  const missingScopes = new Set((missing ?? "").split(" "));
  const missingPermissions = describeScopes(provider, (scope) =>
    missingScopes.has(scope),
  );
  // What was allowed is the rest of what the app asks for, less what the
  // connection lacks without it being reported (a permission no tool waits
  // on). Only read beside something missing: a full sign-in has nothing to
  // compare.
  const unheldScopes = new Set((unheld ?? "").split(" "));
  const allowedPermissions =
    missingPermissions.length > 0
      ? describeScopes(
          provider,
          (scope) => !missingScopes.has(scope) && !unheldScopes.has(scope),
        )
      : [];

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
      hasDefaults={hasEnvDefaults || hasAppConfig}
      status={status === "success" || status === "error" ? status : undefined}
      errorMessage={message}
      errorReason={reason === "cancelled" ? "cancelled" : undefined}
      connectionId={connectionId}
      connectedId={connected}
      startWithApiKey={method === "api_key"}
      vaultId={vaultId}
      orgId={orgId}
      settingsOrgId={settingsOrg ?? orgId}
      missingPermissions={missingPermissions}
      allowedPermissions={allowedPermissions}
      gaveNothing={nothing === "1"}
      // A sign-in that asks for nothing gives the same again: what is
      // missing is added on the app at its provider, not here.
      retryAdds={!setAtProvider(provider)}
      startNow={start === "now"}
      sessionId={session}
      another={another === "1"}
      sameAccount={same === "1"}
    />
  );
}
