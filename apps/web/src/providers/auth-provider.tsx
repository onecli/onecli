"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { AuthContextValue } from "@/lib/auth/types";
import { AuthProviderImpl } from "@/lib/auth/auth-provider";

export type { AuthUser, AuthContextValue } from "@/lib/auth/types";

const AuthContext = createContext<AuthContextValue | null>(null);

export { AuthContext };

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
};

/**
 * The signed-in person's id, or null outside a sign-in (a page drawn on its
 * own, as in a test). For what this browser keeps per person and never
 * for access: the API decides who the caller is.
 */
export const useSignedInUserId = (): string | null =>
  useContext(AuthContext)?.user?.id ?? null;

export const AuthProvider = ({
  children,
  localSignIn,
}: {
  children: ReactNode;
  /** The server's `localSignIn` answer, read by the root layout. */
  localSignIn: boolean;
}) => <AuthProviderImpl localSignIn={localSignIn}>{children}</AuthProviderImpl>;
