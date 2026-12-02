/**
 * What one call to the gateway's door for the api names, read from the body
 * a test's `fetch` stand-in was given (`POST /internal/cache/invalidate`,
 * sent by `flushGatewayCache` in `lib/gateway-invalidate.ts`).
 *
 * A flush names either vaults or one whole organization. A vault is
 * answered as its id, an organization as `org:` and its id, so a test can
 * tell "this vault only" from "every vault of the organization".
 *
 * Anything that is not such a body (no body, not JSON text, another shape)
 * names nothing.
 */
export const doorFlushScopes = (body: unknown): string[] => {
  if (typeof body !== "string") return [];
  const sent: unknown = JSON.parse(body);
  if (typeof sent !== "object" || sent === null) return [];
  const named: string[] = [];
  if ("workspaceIds" in sent && Array.isArray(sent.workspaceIds)) {
    for (const id of sent.workspaceIds) {
      if (typeof id === "string") named.push(id);
    }
  }
  if ("organizationId" in sent && typeof sent.organizationId === "string") {
    named.push(`org:${sent.organizationId}`);
  }
  return named;
};
