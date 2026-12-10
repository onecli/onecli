"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { PasswordInput } from "@/components/password-input";
import { useAuth } from "@/providers/auth-provider";
import { AuthScreen } from "@/lib/auth/_components/auth-screen";
import { AuthDivider } from "@/lib/auth/_components/auth-divider";
import { AuthFormError } from "@/lib/auth/_components/auth-form-error";
import { AgentAuthLink } from "@/lib/auth/_components/agent-auth-link";
import { GoogleButton } from "@/lib/auth/_components/google-button";
import { redirectErrorMessage } from "@/lib/auth/auth-errors";
import { usePostAuthRedirect } from "@/lib/auth/use-post-auth-redirect";
import { AuthSyncError } from "@/lib/auth/_components/auth-sync-error";
import { PendingLanding } from "@/lib/dashboard/shell/pending-landing";

export interface OnpremLoginContentProps {
  /** Whether a "Continue with Google" button should be offered. */
  googleConfigured: boolean;
  /**
   * Whether this deployment can send email. Gates the password-reset offer:
   * without a provider the link would promise a message nobody can receive.
   */
  emailConfigured: boolean;
  /**
   * Where this install serves `auth.md`, for an agent that reached the
   * screen. Null when the install's API address cannot be read.
   */
  authMdUrl: string | null;
}

/** The self-hosted sign-in screen: email and password, plus Google if wired. */
export const OnpremLoginContent = ({
  googleConfigured,
  emailConfigured,
  authMdUrl,
}: OnpremLoginContentProps) => {
  const { isAuthenticated, signIn, signInWithPassword } = useAuth();
  const searchParams = useSearchParams();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncError = usePostAuthRedirect();

  // A refused social sign-in comes back here as a redirect rather than a
  // response, so its reason arrives in the query string.
  const redirectError = searchParams.get("error");

  const submit = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await signInWithPassword?.(email.trim(), password);
      // Deliberately stays submitting: the session has to propagate and the
      // redirect effect above takes over. Re-enabling the button here would
      // invite a second submit during that gap.
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
      setSubmitting(false);
    }
  };

  // Signed in: the dashboard's skeleton holds the screen while the landing
  // is looked up, so the form gives way straight to the dashboard filling
  // in. A failure replaces it: someone whose sign-in succeeded but whose
  // account could not be resolved must not wait on it indefinitely. While
  // the session is still being checked the form stands, as the server drew
  // it: nearly everyone on this page is signed out.
  if (isAuthenticated) {
    return syncError ? (
      <AuthSyncError message={syncError} />
    ) : (
      <PendingLanding />
    );
  }

  const canSubmit = email.trim() !== "" && password !== "" && !submitting;

  return (
    <AuthScreen title="Log in">
      {googleConfigured && (
        <>
          <GoogleButton
            label="Continue with Google"
            pending={redirecting}
            disabled={submitting}
            onClick={() => {
              setRedirecting(true);
              signIn();
            }}
          />
          <AuthDivider />
        </>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) submit();
        }}
        className="space-y-4"
      >
        <Input
          type="email"
          aria-label="Email"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          autoFocus
          disabled={submitting}
        />
        <PasswordInput
          aria-label="Password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
          disabled={submitting}
        />
        <Button
          size="lg"
          type="submit"
          className="w-full text-base"
          loading={submitting}
          disabled={!canSubmit}
        >
          {submitting ? "Signing in…" : "Sign in"}
        </Button>
      </form>

      {emailConfigured && (
        <p className="text-muted-foreground mt-4 text-center text-xs">
          <a
            href="/auth/forgot-password"
            className="hover:text-foreground underline"
          >
            Forgot your password?
          </a>
        </p>
      )}

      <p className="text-muted-foreground mt-4 text-center text-xs">
        New here?{" "}
        <a href="/auth/signup" className="hover:text-foreground underline">
          Create an account
        </a>
      </p>

      <AgentAuthLink href={authMdUrl} className="mt-4" />

      <AuthFormError
        message={
          error ?? (redirectError ? redirectErrorMessage(redirectError) : null)
        }
      />
    </AuthScreen>
  );
};
