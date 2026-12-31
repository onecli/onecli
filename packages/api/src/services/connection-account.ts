// The account an existing connection signs in as, for the sign-in that
// re-authenticates it (Reconnect, Add permissions).
//
// A provider that is told the account goes straight to its permissions
// screen instead of asking which account first. It is a hint and nothing
// more: the person can still pick another account there, and a sign-in goes
// ahead the same without one.

import { db } from "@onecli/db";
import { asRecord } from "../lib/connection-display";
import { logger } from "../lib/logger";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import { scopeWhere } from "./tenant-scope";
import type { TenantScope, VaultScope } from "./tenant-scope";

// One plain address and nothing else, so no other text reaches a URL sent
// to the provider. An address this does not read simply gets no hint.
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/**
 * The email address of the account behind `connectionId`, when it is a
 * connection of `provider` the caller's own vault or organization holds.
 * Undefined for a new connection, another tenant's, one with no address on
 * record (a username that is not one does not count), and when the lookup
 * fails.
 */
export const connectionAccountHint = async (
  scope: TenantScope,
  provider: string,
  connectionId: string | undefined,
): Promise<string | undefined> => {
  if (!connectionId) return undefined;
  try {
    const row = await db.appConnection.findFirst({
      where: {
        id: connectionId,
        provider,
        deletedAt: null,
        ...scopeWhere(scope),
      },
      select: { metadata: true },
    });
    // Google's apps record the address as `username`, others as `email`.
    const metadata = asRecord(row?.metadata);
    return [metadata?.email, metadata?.username].find(
      (value): value is string =>
        typeof value === "string" && EMAIL.test(value),
    );
  } catch (err) {
    logger.debug({ err, provider }, "connection account hint lookup failed");
    return undefined;
  }
};

/**
 * What a provider's sign-in is told about the account. A connection being
 * signed in again names its own (`accountHint`). A new connection of an app
 * the vault (its own, or shared with it) or the organization already has is
 * one more account, so the provider is asked to let the person choose
 * (`chooseAccount`): it would otherwise go on with the account that is
 * there. Empty for a first one, and when the lookup fails: the sign-in goes
 * ahead the same.
 */
export const signInAccount = async (
  at: VaultScope | { organizationId: string },
  provider: string,
  connectionId: string | undefined,
): Promise<{ accountHint?: string; chooseAccount?: true }> => {
  const { organizationId } = at;
  const vaultId = "workspaceId" in at ? at.workspaceId : null;
  const own: TenantScope =
    vaultId === null ? { organizationId } : { workspaceId: vaultId };
  if (connectionId) {
    const accountHint = await connectionAccountHint(
      own,
      provider,
      connectionId,
    );
    return accountHint ? { accountHint } : {};
  }
  try {
    const shared =
      vaultId === null
        ? []
        : await getServiceLinkHooks().linkedServiceIds(db, {
            organizationId,
            vaultId,
            table: "connection",
          });
    const held = await db.appConnection.findFirst({
      where: {
        provider,
        deletedAt: null,
        OR: [
          scopeWhere(own),
          { id: { in: shared }, ...scopeWhere({ organizationId }) },
        ],
      },
      select: { id: true },
    });
    return held ? { chooseAccount: true } : {};
  } catch (err) {
    logger.debug({ err, provider }, "held account lookup failed");
    return {};
  }
};
