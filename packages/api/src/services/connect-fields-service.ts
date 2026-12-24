import { db } from "@onecli/db";
import { getApp } from "../apps/registry";
import { connectFieldValues } from "../lib/connection-display";
import { ServiceError } from "./errors";
import { getService } from "./service-service";
import type { VaultCaller } from "./vault-service";

/**
 * What a connection's connect form starts from when it is connected again:
 * the fields its app marks `prefill` (an AWS access key id, its region),
 * read from the connection's non-secret metadata.
 *
 * Zero credentials: the selects below read `metadata` alone, never
 * `credentials`. From it only the marked fields reach the answer, and a
 * field marked `secret` never does, whatever its app says.
 */

/** Every field of the app's forms: its own method and any alternate. */
const formFieldsOf = (provider: string) => {
  const app = getApp(provider);
  if (!app) return [];
  return [app.connectionMethod, ...(app.additionalMethods ?? [])].flatMap(
    (method) => (method.type === "oauth" ? [] : method.fields),
  );
};

/** For a service of a vault the caller can use. A key has no form. */
export const getServiceConnectFields = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<Record<string, string>> => {
  // Fences the organization and checks the vault, as every service read does.
  const view = await getService(caller, serviceId);
  if (view.kind !== "app" || view.app === null) return {};
  const row = await db.appConnection.findFirst({
    where: {
      id: view.id,
      scope: "workspace",
      deletedAt: null,
      workspace: { organizationId: caller.organizationId },
    },
    select: { metadata: true },
  });
  return connectFieldValues(formFieldsOf(view.app), row?.metadata);
};

/**
 * For a connection that belongs to the organization itself (a shared
 * service). The organization is in the `where`: another organization's id,
 * and a vault's own connection, are NOT_FOUND.
 */
export const getOrgConnectionConnectFields = async (
  organizationId: string,
  connectionId: string,
): Promise<Record<string, string>> => {
  const row = await db.appConnection.findFirst({
    where: {
      id: connectionId,
      scope: "organization",
      organizationId,
      deletedAt: null,
    },
    select: { provider: true, metadata: true },
  });
  if (!row) throw new ServiceError("NOT_FOUND", "Connection not found.");
  return connectFieldValues(formFieldsOf(row.provider), row.metadata);
};
