import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import { RESET_PASSWORD_PREVIEW } from "@/lib/link-previews";
import { ResetPasswordContent } from "./_components/reset-password-content";

export const metadata: Metadata = RESET_PASSWORD_PREVIEW;

/**
 * Redeeming a password-reset link. Only where this server runs the local
 * sign-in. A build with its own sign-in owns its own recovery flow.
 */
export default function ResetPasswordPage() {
  if (!buildCapability("localSignIn")) redirect("/auth/login");
  return <ResetPasswordContent />;
}
