import { redirect } from "next/navigation";
import { DomainSignInContent, domainSignInPresent } from "@private/sign-in";

export default function Page() {
  // A build without the domain sign-in piece has nothing to look up, so the
  // entry point sends the visitor to the regular login instead of rendering
  // a form whose lookup can only fail.
  if (!domainSignInPresent) {
    redirect("/auth/login");
  }
  return <DomainSignInContent />;
}
