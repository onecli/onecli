import type { ReactNode } from "react";
import { OnpremAuthProvider } from "@/lib/auth/auth-provider-onprem";

// `@private/sign-in` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). The self-hosted sign-in is the only one.
export const HostedAuthProvider = ({ children }: { children: ReactNode }) => (
  <OnpremAuthProvider>{children}</OnpremAuthProvider>
);

export const HostedLoginContent = (): null => null;
export const DomainSignInContent = (): null => null;

/** No sign-in by email domain: its page sends visitors to the login. */
export const domainSignInPresent = false;
