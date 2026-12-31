"use client";

import type { ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type {
  AppDefinition,
  ConnectFileImport,
  ConnectFormField,
  ConnectNote,
  OAuthAccessLevels,
} from "@onecli/api/apps/types";
import { Button } from "@onecli/ui/components/button";
import { bearerAuth } from "@private/browser-auth";
import { managedShortcut } from "@private/guide-links";
import { API_ORIGIN, getAuthToken } from "@/lib/api-fetch";
import { SetupGuideLink } from "@/lib/components/setup-guide-link";
import { orgAppPath } from "@/lib/navigation";
import { AccessLevelSelect } from "./access-level-select";
import { ConnectLayout } from "./connect-layout";
import { ConnectSuccess } from "./connect-success";
import { CredentialsFlow, type SavedAccount } from "./credentials-flow";
import { DatabaseCredentialsFlow } from "./database-credentials-flow";
import { OrDivider } from "./or-divider";
import type { MissingPermission } from "@onecli/api/apps/missing-permissions";

type FlowState = "ready" | "redirecting" | "success" | "error";

interface ConnectFlowProps {
  app: {
    id: string;
    name: string;
    icon: string;
    darkIcon?: string;
    connectionType: string;
    database?: AppDefinition["database"];
    labelHint?: string;
    connectNote?: ConnectNote;
    setupGuideUrl?: string;
    fields?: ConnectFormField[];
    fileImport?: ConnectFileImport;
    apiKeyFields?: ConnectFormField[];
    accessLevels?: OAuthAccessLevels;
  };
  hasDefaults: boolean;
  status?: "success" | "error";
  errorMessage?: string;
  /** Why it failed, when the server knows. `cancelled`: the person
   *  cancelled, or was refused, on the app's own consent screen. Nothing
   *  went wrong, and the screen says so. */
  errorReason?: "cancelled";
  /** The account this connect is of, when it exists: the one to sign in
   *  again, and after a success the one that was. */
  connectionId?: string;
  /** The freshly-CREATED connection (the OAuth callback's `connected` param) —
   * handed to the parent window on success so it can offer agent access.
   * Distinct from `connectionId`: that one was there before. */
  connectedId?: string;
  preContent?: ReactNode;
  /** Open on the API key form of an app that also signs in: the connection
   *  being connected again was made with a key. */
  startWithApiKey?: boolean;
  vaultId?: string;
  orgId?: string;
  /** The organization whose settings hold this app's OAuth app: where
   * "Configure credentials" goes when no window opened this page. */
  settingsOrgId?: string;
  /** Requested permissions the provider didn't grant (the user unticked them
   * on the consent screen). The success screen warns and offers a retry,
   * which re-authenticates `connectionId` (so it can't create a second). */
  missingPermissions?: MissingPermission[];
  /** The rest of what the app asked for, which the user did allow: shown
   *  beside what is missing. */
  allowedPermissions?: MissingPermission[];
  /** The sign-in gave nothing an agent can use. */
  gaveNothing?: boolean;
  /** Whether signing in again can add what is missing. False for an app
   *  whose sign-in asks for nothing: no retry is offered beside the note. */
  retryAdds?: boolean;
  /** A link the person opened to connect just this app: the app's sign-in
   *  opens at once, with no countdown, when there is nothing to choose. */
  startNow?: boolean;
  /** The agent session whose link opened the connect. It goes through the
   *  app's sign-in and back, and the done screen offers to let it use the
   *  app. Nothing on the way gives it anything. */
  sessionId?: string;
  /** One more account of an app the vault has. */
  another?: boolean;
  /** The sign-in was meant to add an account, and the one chosen is in the
   *  vault already (`connectionId`). */
  sameAccount?: boolean;
}

export const ConnectFlow = ({
  app,
  hasDefaults,
  status,
  errorMessage,
  errorReason,
  connectionId,
  connectedId,
  preContent,
  startWithApiKey = false,
  vaultId: explicitVaultId,
  orgId,
  settingsOrgId,
  missingPermissions = [],
  allowedPermissions = [],
  gaveNothing = false,
  retryAdds = true,
  startNow = false,
  sessionId,
  another = false,
  sameAccount = false,
}: ConnectFlowProps) => {
  const [state, setState] = useState<FlowState>(
    status === "success" ? "success" : status === "error" ? "error" : "ready",
  );
  const [error, setError] = useState(errorMessage ?? "");
  const [countdown, setCountdown] = useState(3);
  const redirectedRef = useRef(false);
  const [mode, setMode] = useState<"oauth" | "apikey">(
    startWithApiKey && app.apiKeyFields?.length ? "apikey" : "oauth",
  );
  const CredentialForm = app.database
    ? DatabaseCredentialsFlow
    : CredentialsFlow;
  // The credentials flow reports the account it saved client-side (the OAuth
  // path delivers the same in the success redirect's params).
  const [saved, setSaved] = useState<SavedAccount | null>(null);
  const onSaved = (account: SavedAccount) => {
    setSaved(account);
    setState("success");
  };
  const newId = connectedId ?? saved?.connection?.id;
  const hasApiKeyAlternate = !!app.apiKeyFields?.length;
  const [accessLevel, setAccessLevel] = useState(
    app.accessLevels?.defaultValue,
  );
  // Whether the ready screen counts down and redirects on its own. Off when
  // the user has something to decide or read first: an API-key alternate to
  // pick instead of OAuth, an access level to choose, or a connect note (e.g.
  // an admin-only prerequisite) that must not race a 3-second redirect. The
  // timer and the "Auto-connecting" label both key off this, so neither can
  // show without the other.
  const autoRedirects =
    hasDefaults &&
    app.connectionType === "oauth" &&
    !hasApiKeyAlternate &&
    !app.accessLevels &&
    !app.connectNote;

  // Choosing another account is a new sign-in, not one of the account that
  // is there.
  const signsInAgain = sameAccount ? undefined : connectionId;
  const signIn = useCallback(
    async (again: string | undefined) => {
      if (redirectedRef.current) return;
      redirectedRef.current = true;
      setState("redirecting");
      const params = new URLSearchParams();
      if (again) params.set("connectionId", again);
      if (accessLevel) params.set("access_level", accessLevel);

      const token = await getAuthToken();
      if (token) params.set("_token", token);
      if (explicitVaultId) params.set("_workspace", explicitVaultId);
      if (orgId) params.set("_org", orgId);
      if (sessionId) params.set("session", sessionId);

      const qs = params.toString();
      const authorizeUrl = `${API_ORIGIN}/v1/apps/${app.id}/authorize${qs ? `?${qs}` : ""}`;
      window.location.href = authorizeUrl;
    },
    [app.id, accessLevel, explicitVaultId, orgId, sessionId],
  );
  const doRedirect = useCallback(
    () => signIn(signsInAgain),
    [signIn, signsInAgain],
  );

  // A connect link: straight to the app's sign-in.
  useEffect(() => {
    if (state === "ready" && autoRedirects && startNow) void doRedirect();
  }, [state, autoRedirects, startNow, doRedirect]);

  // Countdown timer for auto-redirect
  useEffect(() => {
    if (state !== "ready" || !autoRedirects || startNow) return;

    setCountdown(3);
    const interval = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(interval);
          doRedirect();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [state, autoRedirects, startNow, doRedirect]);

  if (state === "success") {
    return (
      <ConnectLayout
        appName={app.name}
        appIcon={app.icon}
        appDarkIcon={app.darkIcon}
        variant="success"
        // Not "Done" while there is more to do under it: permissions left
        // out, or an agent that waits for a click.
        title={
          sameAccount
            ? `This ${app.name} account is already connected`
            : sessionId || missingPermissions.length > 0
              ? `${app.name} is connected`
              : undefined
        }
      >
        <ConnectSuccess
          appName={app.name}
          appIcon={app.icon}
          provider={app.id}
          connectedId={newId}
          accountId={newId ?? saved?.connectionId ?? connectionId}
          missingPermissions={missingPermissions}
          allowedPermissions={allowedPermissions}
          gaveNothing={gaveNothing}
          vaultId={explicitVaultId}
          orgId={settingsOrgId}
          sessionId={sessionId}
          onChooseAnother={
            sameAccount
              ? () => {
                  redirectedRef.current = false;
                  void doRedirect();
                }
              : undefined
          }
          onRetry={
            retryAdds
              ? () => {
                  redirectedRef.current = false;
                  // What was left out is the account's that signed in, also
                  // when it is one the vault had.
                  void signIn(connectionId);
                }
              : undefined
          }
        />
      </ConnectLayout>
    );
  }

  // API key alternate for an OAuth-primary app (e.g. Attio) when the user
  // chose "Use an API key instead".
  if (mode === "apikey" && app.apiKeyFields?.length && state !== "error") {
    return (
      <CredentialForm
        app={{ ...app, connectionType: "api_key" }}
        fields={app.apiKeyFields}
        method="api_key"
        connectionId={connectionId}
        another={another}
        preContent={preContent}
        vaultId={explicitVaultId}
        orgId={orgId}
        onBack={() => setMode("oauth")}
        onSuccess={onSaved}
      />
    );
  }

  // Credentials flow — render form instead of OAuth redirect
  if (
    (app.connectionType === "api_key" ||
      app.connectionType === "credentials_import") &&
    app.fields &&
    state !== "error"
  ) {
    return (
      <CredentialForm
        app={app}
        fields={app.fields}
        fileImport={app.fileImport}
        connectionId={connectionId}
        another={another}
        preContent={preContent}
        vaultId={explicitVaultId}
        orgId={orgId}
        onSuccess={onSaved}
      />
    );
  }

  if (state === "error") {
    const cancelled = errorReason === "cancelled";
    const words = !cancelled
      ? {
          title: `Could not connect ${app.name}`,
          text: error || "Something went wrong.",
          retry: "Try again",
        }
      : connectionId
        ? {
            title: "Nothing was changed",
            text: `The sign-in was not completed. Your ${app.name} connection works as before.`,
            retry: "Sign in again",
          }
        : {
            title: `${app.name} was not connected`,
            text: "The sign-in was not completed.",
            retry: `Connect ${app.name}`,
          };
    // A bearer sign-in names its vault or organization on every call. With
    // neither, the retry would only be refused: the person starts again
    // from the page that knows them.
    const noScope = bearerAuth && !explicitVaultId && !orgId;
    return (
      <ConnectLayout
        appName={app.name}
        appIcon={app.icon}
        appDarkIcon={app.darkIcon}
        variant="error"
      >
        <div className="flex flex-col items-center gap-5 py-4">
          <div className="text-center">
            <p className="text-sm font-medium">{words.title}</p>
            <p className="mt-1.5 max-w-70 text-xs leading-relaxed text-muted-foreground">
              {words.text}
            </p>
            {noScope ? (
              <p className="mt-1.5 max-w-70 text-xs leading-relaxed text-muted-foreground">
                Close this window and start again from OneCLI.
              </p>
            ) : null}
          </div>
          {noScope ? (
            <Button variant="outline" size="sm" onClick={() => window.close()}>
              Close
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setError("");
                setState("ready");
              }}
            >
              {words.retry}
            </Button>
          )}
        </div>
      </ConnectLayout>
    );
  }

  if (!hasDefaults) {
    return (
      <ConnectLayout
        appName={app.name}
        appIcon={app.icon}
        appDarkIcon={app.darkIcon}
      >
        <div className="flex flex-col items-center gap-5 py-4">
          <div className="text-center">
            <p className="text-sm font-medium">Configuration required</p>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
              {app.name} needs OAuth credentials before connecting.
            </p>
          </div>
          <SetupGuideLink appName={app.name} url={app.setupGuideUrl} />
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              // A full page (an agent's link) has no window to hand back to:
              // it goes to the app's settings itself.
              if (!window.opener && settingsOrgId) {
                window.location.assign(orgAppPath(settingsOrgId, app.id));
                return;
              }
              try {
                window.opener?.postMessage(
                  {
                    type: "app-configure",
                    provider: app.id,
                  },
                  window.location.origin,
                );
              } catch {
                // Cross-origin or no opener
              }
              window.close();
            }}
          >
            Configure credentials
          </Button>
          {hasApiKeyAlternate && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setMode("apikey")}
            >
              Use an API key instead
            </Button>
          )}
          {managedShortcut() && (
            <>
              <OrDivider label="or" className="pt-1" />
              <p className="text-muted-foreground text-xs">
                Skip setup with{" "}
                <a
                  href="https://app.onecli.sh"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-foreground underline decoration-foreground/20 underline-offset-2 transition-colors hover:decoration-foreground/60"
                >
                  OneCLI Cloud
                </a>
              </p>
            </>
          )}
        </div>
      </ConnectLayout>
    );
  }

  // Ready / redirecting state
  const isRedirecting = state === "redirecting" || (startNow && autoRedirects);
  const showCountdown =
    state === "ready" && autoRedirects && !startNow && countdown > 0;
  const totalSeconds = 3;
  const progress = showCountdown
    ? Math.round(((totalSeconds - countdown) / totalSeconds) * 100)
    : isRedirecting
      ? 100
      : null;

  return (
    <ConnectLayout
      appName={app.name}
      appIcon={app.icon}
      appDarkIcon={app.darkIcon}
      progress={progress}
    >
      <div className="flex flex-col items-center gap-6 py-4">
        {isRedirecting ? null : (
          <SetupGuideLink appName={app.name} url={app.setupGuideUrl} />
        )}
        {/* An app with an access-level choice shows that choice instead of
            the generic "Taking you to" text. */}
        {isRedirecting || !app.accessLevels ? (
          <div className="text-center">
            <p className="text-sm text-muted-foreground">
              {isRedirecting
                ? `Redirecting to ${app.name}...`
                : `Taking you to ${app.name}`}
            </p>
            {isRedirecting ? null : (
              <p className="text-sm text-muted-foreground mt-0.5">
                {connectionId
                  ? "Re-authenticate to refresh your credentials"
                  : "Please authenticate to continue"}
              </p>
            )}
          </div>
        ) : null}

        {isRedirecting ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            <span>Opening {app.name}...</span>
          </div>
        ) : (
          <div className="w-full space-y-3">
            {app.connectNote && (
              <div
                className="space-y-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-center text-xs text-muted-foreground"
                data-testid="connect-note"
              >
                <p>{app.connectNote.text}</p>
                {app.connectNote.fallback && <p>{app.connectNote.fallback}</p>}
                {app.connectNote.link && (
                  <a
                    href={app.connectNote.link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block underline underline-offset-2 hover:text-foreground"
                  >
                    {app.connectNote.link.label}
                  </a>
                )}
              </div>
            )}
            {app.accessLevels && accessLevel && (
              <AccessLevelSelect
                levels={app.accessLevels}
                value={accessLevel}
                onChange={setAccessLevel}
              />
            )}
            <Button className="w-full" onClick={doRedirect}>
              Connect to {app.name}
            </Button>
            {showCountdown && (
              <p className="text-center text-xs text-muted-foreground">
                Auto-connecting in {countdown}s
              </p>
            )}
            {hasApiKeyAlternate && (
              <>
                <OrDivider label="or" />
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() => setMode("apikey")}
                >
                  Use an API key instead
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </ConnectLayout>
  );
};
