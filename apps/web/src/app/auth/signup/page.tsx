import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { registrationState } from "@onecli/api/lib/registration";
import { logger } from "@onecli/api/lib/logger";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import { authMdUrl } from "@onecli/api/lib/agent-auth-discovery";
import { GOOGLE_CLIENT_ID } from "@/lib/env";
import { tokenSignUpPage } from "@private/sharing-server";
import { SignupContent } from "./_components/signup-content";

export const metadata: Metadata = { title: "Create your account" };

/**
 * Creating an account. Registration is open on self-host — every account gets
 * its own organization — so this page is always reachable; the server only
 * decides which framing the visitor sees:
 *
 *  - **First run** — the instance has no account yet, and the one being
 *    created is its first (possibly adopting a pre-2.0 install's data).
 *  - **From a link**: a build with members may answer a `token` in the
 *    address with its own screen (`@private/sharing-server`). A build
 *    without returns nothing, and the visitor signs up as anyone else does.
 *  - **Otherwise** — an ordinary signup that starts an organization of its
 *    own.
 *
 * Only where this server runs the local sign-in. A build with its own sign-in
 * signs people up inside its login screen. If the state cannot be read, the
 * visitor is sent to the login screen, which has its own failure copy.
 */
export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  if (!buildCapability("localSignIn")) redirect("/auth/login");

  const { token } = await searchParams;

  if (token) {
    const fromLink = await tokenSignUpPage(token, Boolean(GOOGLE_CLIENT_ID));
    if (fromLink) return fromLink;
  }

  let state;
  try {
    state = await registrationState();
  } catch (err) {
    logger.error(
      { err },
      "could not read the deployment's account state — showing sign-in",
    );
    redirect("/auth/login");
  }

  return (
    <SignupContent
      googleConfigured={Boolean(GOOGLE_CLIENT_ID)}
      firstAccount={state.firstAccount}
      adoptsExistingInstall={state.adoptsExistingInstall}
      authMdUrl={authMdUrl()}
    />
  );
}
