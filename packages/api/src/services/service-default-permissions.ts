import type { Prisma } from "@onecli/db";
import {
  appDefaultWrite,
  deleteServicePermissionsInTx,
  KEY_DEFAULT,
  writeServicePermissionsInTx,
  type PermissionService,
  type PermissionWrite,
} from "./permission-service";

/**
 * The permissions an organization service starts with on a vault it is shared
 * with: a key is always allowed, and an app gets what a new connect writes
 * on a vault's own app (`appDefaultWrite`, everything allowed). So a shared
 * app and an app connected in the vault start the same, and every tool has
 * a row of its own.
 */
export const defaultServiceWrite = (
  service: PermissionService,
): PermissionWrite =>
  service.table === "secret" ? KEY_DEFAULT : appDefaultWrite(service.provider);

/**
 * Puts one service at its default on one vault: the vault's permission rows
 * for the service are removed, then the default is written. So sharing a service
 * again starts at the default.
 *
 * It checks nothing about who may name the service. The caller has: this is
 * for code that has just decided the vault may use the service. The caller
 * also holds the vault's scope lock and publishes after.
 */
export const writeServiceDefaultPermissionsInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  service: PermissionService,
  userId: string | null,
): Promise<void> => {
  await deleteServicePermissionsInTx(tx, vaultId, service);
  await writeServicePermissionsInTx(
    tx,
    organizationId,
    vaultId,
    service,
    defaultServiceWrite(service),
    userId,
  );
};
