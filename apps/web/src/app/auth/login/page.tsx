import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { registrationState } from "@onecli/api/lib/registration";
import { isEmailConfigured } from "@onecli/api/services/email-service";
import { logger } from "@onecli/api/lib/logger";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import { authMdUrl } from "@onecli/api/lib/agent-auth-discovery";
import { GOOGLE_CLIENT_ID } from "@/lib/env";
import { LoginContent } from "./_components/login-content";

export const metadata: Metadata = { title: "Log in" };

/**
 * Whether this deployment is still waiting for its first account decides which
 * screen a visitor should be on: until then there is nothing to log in TO, so
 * everyone is sent to the signup form. Once an account exists, both screens
 * are offered and cross-link each other.
 *
 * Resolved on the server rather than fetched by the browser: a client-side
 * answer would render "Log in" and then swap it out, on the very first screen
 * an operator ever sees.
 *
 * A database that cannot answer resolves to "established" — the safe
 * direction. It shows the sign-in form (which will fail with its own message)
 * instead of turning a transient blip into an error page where the login used
 * to be.
 */
const awaitingFirstAccount = async (): Promise<boolean> => {
  // A build with its own sign-in owns sign-up inside its login screen; the
  // local first-account question does not apply there.
  if (!buildCapability("localSignIn")) return false;
  try {
    return (await registrationState()).firstAccount;
  } catch (err) {
    logger.error(
      { err },
      "could not read the deployment's account state — showing sign-in",
    );
    return false;
  }
};

export default async function LoginPage() {
  const local = buildCapability("localSignIn");
  if (await awaitingFirstAccount()) {
    redirect("/auth/signup");
  }

  return (
    <LoginContent
      localSignIn={local}
      googleConfigured={local && Boolean(GOOGLE_CLIENT_ID)}
      // No mail provider means a reset link can never arrive, so the offer is
      // hidden rather than made and silently broken.
      emailConfigured={local && isEmailConfigured()}
      // This install's own auth.md, for an agent that reached the form: the
      // hosted one would send it to another service. A build with its own
      // sign-in links its own.
      authMdUrl={local ? authMdUrl() : null}
    />
  );
}
