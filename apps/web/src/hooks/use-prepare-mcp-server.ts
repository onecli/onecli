"use client";

import { useMutation } from "@tanstack/react-query";
import { prepareMcpServer } from "@/lib/api/mcp-servers";

/** Makes a remote MCP server ready to sign in to. It adds no service (the
 *  sign-in that follows does, on another page), and no read of the popup
 *  is cached, so nothing is marked stale after it. */
export const usePrepareMcpServer = () =>
  useMutation({
    mutationFn: prepareMcpServer,
    retry: false,
    gcTime: 0,
  });
