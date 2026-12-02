import type { Prisma } from "@onecli/db";
import {
  appDefaultWrite,
  deleteItemPermissionsInTx,
  KEY_DEFAULT,
  writeItemPermissionsInTx,
  type PermissionItem,
  type PermissionWrite,
} from "./permission-service";

/**
 * The permissions an organization item starts with on a vault it is shared
 * with: a key is always allowed, and an app gets what a new connect writes
 * on a vault's own app (`appDefaultWrite`, everything allowed). So a shared
 * app and an app connected in the vault start the same, and every tool has
 * a row of its own.
 */
export const defaultItemWrite = (item: PermissionItem): PermissionWrite =>
  item.table === "secret" ? KEY_DEFAULT : appDefaultWrite(item.provider);

/**
 * Puts one item at its default on one vault: the vault's permission rows
 * for the item are removed, then the default is written. So sharing an item
 * again starts at the default.
 *
 * It checks nothing about who may name the item. The caller has: this is
 * for code that has just decided the vault may use the item. The caller
 * also holds the vault's scope lock and publishes after.
 */
export const writeItemDefaultPermissionsInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  item: PermissionItem,
  userId: string | null,
): Promise<void> => {
  await deleteItemPermissionsInTx(tx, vaultId, item);
  await writeItemPermissionsInTx(
    tx,
    organizationId,
    vaultId,
    item,
    defaultItemWrite(item),
    userId,
  );
};
