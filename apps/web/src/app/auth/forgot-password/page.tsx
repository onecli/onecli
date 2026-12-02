import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { isEmailConfigured } from "@onecli/api/services/email-service";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import { ForgotPasswordContent } from "./_components/forgot-password-content";

export const metadata: Metadata = { title: "Reset your password" };

/**
 * Requesting a password-reset link. Only where this server runs the local
 * sign-in, and only where email can actually be sent: a deployment with no
 * provider would take the request and silently do nothing.
 */
export default function ForgotPasswordPage() {
  if (!buildCapability("localSignIn") || !isEmailConfigured())
    redirect("/auth/login");
  return <ForgotPasswordContent />;
}
