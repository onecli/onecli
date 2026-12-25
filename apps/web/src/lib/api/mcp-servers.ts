import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";
import { vaultScope } from "@/lib/api/client";

const prepared = z.object({ id: z.string(), url: z.string() });

const refusal = z.object({ error: z.object({ message: z.string() }) });

export type PrepareMcpServerResult =
  | { ok: true; server: z.infer<typeof prepared> }
  | { ok: false; message: string };

/**
 * Make a remote MCP server ready to sign in to, from its URL. A refusal
 * comes back with the server's own sentence, written for a person.
 */
export const prepareMcpServer = async (
  body: { url: string },
  vaultId?: string,
): Promise<PrepareMcpServerResult> => {
  const res = await apiFetch("/v1/apps/remote-mcp/servers", {
    ...vaultScope(vaultId),
    method: "POST",
    body: JSON.stringify(body),
  });
  const json: unknown = await res.json().catch(() => null);
  if (res.ok) {
    const server = prepared.safeParse(json);
    if (server.success) return { ok: true, server: server.data };
  }
  const refused = refusal.safeParse(json);
  return {
    ok: false,
    message: refused.success
      ? refused.data.error.message
      : "This server could not be set up. Try again.",
  };
};
