"use client";

import { useMe } from "@/hooks/use-me";
import { useAuth } from "@/providers/auth-provider";

/**
 * Your name as you saved it (`GET /v2/me`), or the sign-in's own while that
 * loads. The sign-in's can be the provider's (a Google profile) and not the
 * one you chose, so it only fills the first moment. Null when neither has
 * one.
 */
export const useOwnName = (): string | null => {
  const { user } = useAuth();
  const { data: me } = useMe();
  return me ? me.user.name : (user?.name ?? null);
};
