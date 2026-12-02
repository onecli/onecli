"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { apiFetch } from "@/lib/api-fetch";
import { postAuthLanding } from "@/lib/auth/post-auth-landing";
import { takeParkedReturn } from "@/lib/auth/post-auth-return";
import { takeParkedHandoff } from "@private/post-auth-handoff";
import {
  onboardingLanding,
  type SessionLanding,
} from "@/lib/screens/onboarding/onboarding-landing";

/**
 * A step this sign-in takes instead of the plain landing: the page that
 * started it (a build with members has one) knows what the person came for.
 */
export interface PostAuthStep {
  /** The session sync this sign-in needs instead of the plain one. */
  sessionUrl: string;
  /**
   * Runs once the sync lands, and navigates. Returns a sentence when it
   * cannot finish, shown in place of the spinner.
   */
  afterSync: () => Promise<string | null>;
}

/**
 * Send a freshly authenticated visitor to their dashboard.
 *
 * The `GET /v1/auth/session` call is not just a lookup: it is what provisions
 * a brand-new account's organization, workspace and default agent, and what
 * hands a pre-2.0 deployment's data to the account that just registered. So
 * both the sign-in and the sign-up screens have to go through here — a plain
 * `window.location` jump to the dashboard would skip it and land on an
 * account that owns nothing.
 *
 * Returns a message when it cannot finish, because the screens render a
 * spinner while this runs: a failure that is only logged leaves someone who
 * has just signed in successfully watching it forever with nothing to act on.
 *
 * `step` (memoized by its caller: it is an effect dependency) replaces the
 * plain sync and landing.
 */
export const usePostAuthRedirect = (step?: PostAuthStep): string | null => {
  const router = useRouter();
  const { isAuthenticated, user, signOut } = useAuth();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated || !user) return;

    const syncUser = async () => {
      try {
        // A hand-off another page parked before sending this person to sign
        // in (a build with members has them: `@private/post-auth-handoff`).
        // It picks the sync it needs, and where to go once that lands.
        const handoff = takeParkedHandoff({
          ownJoin: Boolean(step),
        });
        const res = await apiFetch(
          handoff
            ? handoff.sessionUrl
            : step
              ? step.sessionUrl
              : "/v1/auth/session",
        );
        if (res.ok) {
          if (handoff) {
            handoff.clear();
            window.location.assign(handoff.target);
            return;
          }
          if (step) {
            const failure = await step.afterSync();
            if (failure) setError(failure);
            return;
          }
          // A page that sent this person to sign in (only a listed page,
          // never another origin): back to it, after the sync made their
          // organization like any plain sign-in. Taken once.
          const parkedReturn = takeParkedReturn();
          if (parkedReturn) {
            router.replace(parkedReturn);
            return;
          }
          // A brand-new account starts on the first-run steps. Everyone
          // else lands where they always did. A parked join link never
          // reaches here, so it keeps its own landing.
          const data = (await res.json()) as SessionLanding & {
            workspaceId?: string;
          };
          router.replace(
            onboardingLanding(data) ??
              (await postAuthLanding(data.workspaceId)),
          );
          return;
        }
        if (res.status === 401) {
          await signOut();
          return;
        }
        if (res.status === 429) {
          // Rate limited: retryable and not a setup failure — don't imply the
          // account is broken.
          setError(
            "Too many requests right now. Please wait a moment and reload.",
          );
          return;
        }
        // Signed in, but the account could not be set up — on a self-hosted
        // upgrade this is the deliberately loud failure of handing the old
        // install over, and it is retryable.
        setError(
          "You are signed in, but setting up your account did not finish. Reload to try again.",
        );
      } catch {
        // Transient error (deploy, network) — don't sign out
        setError("Could not reach the server. Reload to try again.");
      }
    };

    syncUser();
  }, [isAuthenticated, user, router, signOut, step]);

  return error;
};
