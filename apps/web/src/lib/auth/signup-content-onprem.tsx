"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { cn } from "@onecli/ui/lib/utils";
import { PasswordInput } from "@/components/password-input";
import { useAuth } from "@/providers/auth-provider";
import { AuthDivider } from "@/lib/auth/_components/auth-divider";
import { AuthFormError } from "@/lib/auth/_components/auth-form-error";
import { AgentAuthLink } from "@/lib/auth/_components/agent-auth-link";
import { AuthSyncError } from "@/lib/auth/_components/auth-sync-error";
import { GoogleButton } from "@/lib/auth/_components/google-button";
import { redirectErrorMessage } from "@/lib/auth/auth-errors";
import {
  usePostAuthRedirect,
  type PostAuthStep,
} from "@/lib/auth/use-post-auth-redirect";
import { PendingLanding } from "@/lib/dashboard/shell/pending-landing";
import { OnboardingFrame } from "@/lib/screens/onboarding/onboarding-frame";

/** Matches the identity layer's own floor, so the form refuses before the API does. */
const MIN_PASSWORD_LENGTH = 8;

const isValidEmail = (email: string): boolean =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

export interface OnpremSignupContentProps {
  /** Whether a "Sign up with Google" button should be offered. */
  googleConfigured: boolean;
  /** Whether this account is the deployment's first. */
  firstAccount: boolean;
  /** Whether this registration takes over an existing pre-2.0 install. */
  adoptsExistingInstall: boolean;
  /**
   * Where this install serves `auth.md`, for an agent that reached the
   * screen. Absent or null draws no line, and a purposed sign-up never
   * draws it: it stays single-purpose.
   */
  authMdUrl?: string | null;
  /**
   * A sign-up for a purpose the server already resolved (a build with
   * members has one). Each slot is optional: an email the account must use
   * (shown fixed, since another address would be a dead end), a heading and
   * a line under it, whether the Google round trip comes back to this URL,
   * and the step the post-auth sync takes instead of the plain landing.
   * A purposed sign-up offers no login link: it stays single-purpose.
   */
  purpose?: {
    lockedEmail?: string;
    title?: string;
    subtitle?: ReactNode;
    returnHere?: boolean;
    step?: PostAuthStep;
  };
}

/**
 * Create an account. Registration is open — the route serves this screen to
 * anyone — and the server-resolved props pick the framing: the deployment's
 * first account, a pre-2.0 takeover, a purposed sign-up, or an ordinary
 * signup that starts an organization of its own.
 *
 * It draws in the onboarding frame, the first page of the steps a new
 * account goes through. Signing in keeps its own screen.
 */
export const OnpremSignupContent = ({
  googleConfigured,
  firstAccount,
  adoptsExistingInstall,
  authMdUrl,
  purpose,
}: OnpremSignupContentProps) => {
  const { isAuthenticated, signIn, signUpWithPassword } = useAuth();
  const searchParams = useSearchParams();

  const [name, setName] = useState("");
  const [email, setEmail] = useState(purpose?.lockedEmail ?? "");
  const lockedEmail = purpose?.lockedEmail !== undefined;
  const [password, setPassword] = useState("");
  const [passwordTouched, setPasswordTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncError = usePostAuthRedirect(purpose?.step);

  const redirectError = searchParams.get("error");

  const passwordError = useMemo(
    () =>
      password.length > 0 && password.length < MIN_PASSWORD_LENGTH
        ? `Use at least ${MIN_PASSWORD_LENGTH} characters.`
        : null,
    [password],
  );
  // Only after they have left the field: complaining mid-typing about a
  // password that is simply not finished yet is noise.
  const showPasswordError = passwordTouched && passwordError !== null;

  const canSubmit =
    name.trim() !== "" &&
    isValidEmail(email.trim()) &&
    password.length >= MIN_PASSWORD_LENGTH &&
    !submitting;

  const submit = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await signUpWithPassword?.({
        name: name.trim(),
        email: email.trim(),
        password,
      });
      // Stays submitting on purpose — the redirect effect takes it from here.
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not create account.",
      );
      setSubmitting(false);
    }
  };

  // Signed up: the dashboard's skeleton holds the screen while the account
  // is set up and its landing looked up, so the form gives way straight to
  // the dashboard filling in. On an upgrading deployment this is where
  // handing the old install over happens, the one step here that can fail
  // after the account already exists, so its message replaces the skeleton.
  // While the session is still being checked the form stands, as the server
  // drew it.
  if (isAuthenticated) {
    return syncError ? (
      <AuthSyncError message={syncError} />
    ) : (
      <PendingLanding />
    );
  }

  return (
    <OnboardingFrame
      title={purpose?.title ?? "Create your account"}
      subtitle={
        purpose?.subtitle ? (
          purpose.subtitle
        ) : adoptsExistingInstall ? (
          <>
            This account becomes the owner of this
            <br />
            OneCLI instance.
          </>
        ) : firstAccount ? (
          <>
            You are the first here. Set up
            <br />
            this OneCLI instance.
          </>
        ) : (
          <>
            Your account starts with an
            <br />
            organization of its own.
          </>
        )
      }
    >
      {adoptsExistingInstall && (
        <p className="border-border/60 bg-muted/40 text-muted-foreground mb-5 rounded-lg border px-4 py-3 text-sm">
          Your existing organization, workspaces, agents and API keys move to
          this account. There is nothing to migrate by hand.
        </p>
      )}

      {googleConfigured && (
        <>
          <GoogleButton
            label="Sign up with Google"
            pending={redirecting}
            disabled={submitting}
            onClick={() => {
              setRedirecting(true);
              // A purposed sign-up may live in this page's URL (its token):
              // the default callback, the dashboard origin, would drop it
              // across the OAuth round trip.
              signIn(
                purpose?.returnHere
                  ? { callbackURL: window.location.href }
                  : undefined,
              );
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
        className="space-y-3.5"
      >
        <div className="space-y-1.5">
          <Label htmlFor="signup-name">Name</Label>
          <Input
            id="signup-name"
            className="h-10"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="name"
            autoFocus
            disabled={submitting}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-email">Email</Label>
          <Input
            id="signup-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            // Fixed by the purpose: an account under a different address
            // could not serve it, so editing it can only produce a dead end.
            readOnly={lockedEmail}
            aria-readonly={lockedEmail ? true : undefined}
            disabled={submitting}
            className={cn("h-10", lockedEmail && "text-muted-foreground")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="signup-password">Password</Label>
          <PasswordInput
            id="signup-password"
            placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onBlur={() => setPasswordTouched(true)}
            autoComplete="new-password"
            disabled={submitting}
            aria-invalid={showPasswordError || undefined}
            // Named, not just flagged: `aria-invalid` alone tells a screen
            // reader the field is wrong without ever saying why.
            aria-describedby={
              showPasswordError ? "signup-password-error" : undefined
            }
            className={cn("h-10", showPasswordError && "border-destructive")}
          />
          {showPasswordError && (
            <p id="signup-password-error" className="text-destructive text-xs">
              {passwordError}
            </p>
          )}
        </div>
        <Button
          size="lg"
          type="submit"
          className="h-[42px] w-full"
          loading={submitting}
          disabled={!canSubmit}
        >
          {submitting ? "Creating account..." : "Create account"}
        </Button>
      </form>

      {!purpose && !firstAccount && (
        // Two variants go without the link: a purposed screen stays
        // single-purpose (a plain login would lose what it was for), and
        // while the deployment awaits its
        // first account — adoption included — the login page redirects right
        // back here, so the link would be a silent dead end.
        <p className="text-muted-foreground mt-[18px] text-center">
          Already have an account?{" "}
          <a
            href="/auth/login"
            className="text-brand-ink font-medium underline underline-offset-[3px]"
          >
            Log in
          </a>
        </p>
      )}

      {!purpose && <AgentAuthLink href={authMdUrl} className="mt-2.5" />}

      <p className="text-muted-foreground mt-2.5 text-center text-xs">
        By continuing, you acknowledge OneCLI&apos;s{" "}
        <a
          href="https://onecli.sh/privacy"
          className="hover:text-foreground underline"
        >
          Privacy Policy
        </a>
        .
      </p>

      <AuthFormError
        message={
          error ?? (redirectError ? redirectErrorMessage(redirectError) : null)
        }
      />
    </OnboardingFrame>
  );
};
