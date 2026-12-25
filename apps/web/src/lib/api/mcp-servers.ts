import { z } from "zod";
import { v2Post } from "./v2-client";

const prepared = z.object({ id: z.string(), url: z.string() });

export type PreparedMcpServer = z.infer<typeof prepared>;

/**
 * Make a remote MCP server ready to sign in to, from its URL, in one vault.
 * A refusal throws the `/v2` error, with the API's own sentence, written
 * for a person (`refusalText`).
 */
export const prepareMcpServer = async ({
  vaultId,
  url,
}: {
  vaultId: string;
  url: string;
}): Promise<PreparedMcpServer> =>
  prepared.parse(
    await v2Post<unknown>(
      `/vaults/${encodeURIComponent(vaultId)}/mcp-servers`,
      { url },
    ),
  );
