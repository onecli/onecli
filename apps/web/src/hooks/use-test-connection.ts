"use client";

import { useMutation } from "@tanstack/react-query";
import { testConnection } from "@/lib/api/connection-test";

/** Checks a connection. No read of the popup is cached, so nothing is
 *  marked stale after it. */
export const useTestConnection = () =>
  useMutation({
    mutationFn: testConnection,
    retry: false,
  });
