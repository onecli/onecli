"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getCliConnectOptions,
  confirmCliSession,
  confirmIdentity,
} from "./api";

/** The connect screen's organizations, and what the terminal behind `code`
 *  asked for. */
export const useCliConnectOptions = (code?: string) =>
  useQuery({
    queryKey: ["cli-connect-options", code ?? null],
    queryFn: () => getCliConnectOptions(code),
  });

/**
 * Approves the terminal. Its answer names the first-run vault of a
 * brand-new account (`CliConfirmation`).
 */
export const useConfirmCliSession = () =>
  useMutation({
    mutationFn: ({
      code,
      organizationId,
    }: {
      code: string;
      organizationId: string;
    }) => confirmCliSession(code, organizationId),
  });

export const useConfirmIdentity = () =>
  useMutation({
    mutationFn: ({
      organizationId,
      password,
    }: {
      organizationId: string;
      password: string;
    }) => confirmIdentity(organizationId, password),
  });
