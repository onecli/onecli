"use client";

import { useMutation } from "@tanstack/react-query";
import { saveCredentials } from "@/lib/api/connect-credentials";

/** The audited save route owns gateway invalidation. No read of the popup
 *  is cached, so nothing is marked stale here. */
export const useSaveCredentials = () =>
  useMutation({
    mutationFn: saveCredentials,
    retry: false,
    gcTime: 0,
  });
