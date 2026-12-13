"use client";

import { useMe } from "@/hooks/use-me";
import type { Me } from "@/lib/api/me";
import { useApiScope } from "@/providers/api-scope-provider";

/**
 * Whether this person may answer a waiting request with Always allow in
 * this organization. The API's rule (`always-allow-service.ts`): an admin
 * or the owner of the organization. A build with flat teams answers "owner"
 * for every member, so there everyone may.
 *
 * False while the person is not known, so the button is never drawn and
 * then taken away. The API checks again on the answer.
 */
export const mayAlwaysAllow = (
  me: Pick<Me, "organizations"> | undefined,
  organizationId: string | undefined,
): boolean => {
  const role = me?.organizations.find(
    (entry) => entry.id === organizationId,
  )?.role;
  return role === "admin" || role === "owner";
};

/** `mayAlwaysAllow` for the person and the organization of the page drawn. */
export const useCanAlwaysAllow = (): boolean =>
  mayAlwaysAllow(useMe().data, useApiScope().organizationId);
