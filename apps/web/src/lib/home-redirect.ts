import { apiFetch } from "@/lib/api-fetch";
import { takeParkedHandoff } from "@private/post-auth-handoff";
import {
  POST_AUTH_RETURN_KEY,
  readSignInReturn,
} from "@/lib/auth/post-auth-return";
import { workspacePath } from "@/lib/navigation";
import { resolveDefaultHome } from "@/lib/dashboard/default-home";
import {
  onboardingLanding,
  type SessionLanding,
} from "@/lib/screens/onboarding/onboarding-landing";

export const resolveHomeRedirect = async (): Promise<string> => {
  // A join link another page parked before sending this person to sign in
  // (a build with members has them: `@private/post-auth-handoff`). It is
  // cleared before its sync, so a failed sync does not replay it.
  const handoff = takeParkedHandoff();
  if (handoff) {
    handoff.clear();
    await apiFetch(handoff.sessionUrl);
    return handoff.target;
  }

  // A parked post-auth return (a page that sent the user to sign in): a plain
  // return-here with no join semantics: a brand-new user must still
  // get their org bootstrapped by this very sync, or they land back on the
  // finish page org-less. Cleared only after the sync succeeds.
  const postAuthCallback = readSignInReturn(POST_AUTH_RETURN_KEY);

  const res = await apiFetch("/v1/auth/session");
  // Identity conflict (relink rejected) or a 401 from the build's session
  // policy: the login page owns the error UX. Its own session sync hits the
  // same status, shows the reason, and signs out.
  if (res.status === 409 || res.status === 401) return "/auth/login";
  // Rate limited: the login page owns the error UX here too — its own sync
  // hits the same 429 and shows the retry message. Falling through would
  // misroute an existing user to org creation.
  if (res.status === 429) return "/auth/login";
  // Any other failure says nothing about the person's orgs: `/org` asks
  // `/v2/me` and shows a retry when that fails too. Never org creation,
  // which would hand an existing member a second org.
  if (!res.ok) return "/org";
  if (postAuthCallback) {
    localStorage.removeItem(POST_AUTH_RETURN_KEY);
    return postAuthCallback;
  }
  const data = (await res.json()) as SessionLanding & { workspaceId?: string };

  // A brand-new account (a sign-up that came back to the home page, as a
  // Google one does) starts on the first-run steps. A parked return and a
  // join link were both handled above, so they keep their landing.
  const onboarding = onboardingLanding(data);
  if (onboarding) return onboarding;

  // The default org's first workspace and agent, resolved here so the home
  // page goes straight there: through the org's workspaces URL the shell
  // would render empty first, then forward. The org is the last-viewed one
  // validated against the user's actual memberships (their first org when
  // the cookie is stale or foreign), so a cookie left over from a previous
  // account can never misroute into an org they don't belong to. A failed
  // lookup takes `/org`, which picks the same default once the page loads.
  const home = await resolveDefaultHome().catch(() => "/org");
  if (home) return home;

  if (data.workspaceId) return workspacePath(data.workspaceId);

  return "/create-org";
};
