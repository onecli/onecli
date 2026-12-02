"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import {
  getCliConnectOptions,
  confirmCliSession,
  confirmIdentity,
} from "./api";

export const useCliConnectOptions = () =>
  useQuery({
    queryKey: ["cli-connect-options"],
    queryFn: getCliConnectOptions,
  });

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
