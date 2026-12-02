import { randomBytes } from "node:crypto";
import { TEST_KEY_HOST, TEST_KEY_NAME } from "../lib/test-key";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";
import { insertKeyItemInTx, toSecretInput } from "./item-service";
import { withVaultPolicyTx } from "./permission-service";
import { buildSecretCreate } from "./secret-service";

/**
 * The first item in a new person's own Personal vault, after bootstrap
 * commits. Written as any new key item is (`insertKeyItemInTx`): always
 * allow on the vault, with a first version, and audited in the same
 * transaction. The caller catches and logs any failure: a seed never fails
 * sign-up.
 *
 * The fresh bootstrap arms call this, and a build may call it for a
 * Personal vault that has no Test key left when a first call needs one. A
 * joining member's vault gets nothing. The value is random, kept in memory
 * until sealed, and never returned, logged or audited.
 *
 * It runs under the default transaction limit on purpose. The vault is new
 * and holds this one item, so publishing it is small, and sign-up waits on
 * this call: a short limit bounds that wait.
 */
export const seedTestKey = async (
  organizationId: string,
  vaultId: string,
  userId: string,
  userEmail: string,
): Promise<void> => {
  const key = await buildSecretCreate(
    { workspaceId: vaultId },
    toSecretInput({
      kind: "api_key",
      name: TEST_KEY_NAME,
      value: `onecli-test-${randomBytes(16).toString("hex")}`,
      hostPattern: TEST_KEY_HOST,
      injectionConfig: {
        headerName: "Authorization",
        valueFormat: "Bearer {value}",
      },
    }),
  );
  await withAuditTx(
    (tx) =>
      withVaultPolicyTx(
        vaultId,
        userId,
        async (tx) => {
          // Fenced even though the vault was just made: this helper may
          // never put an item on a vault of another organization/person.
          await tx.workspace.findFirstOrThrow({
            where: { id: vaultId, organizationId, personalUserId: userId },
            select: { id: true },
          });
          return insertKeyItemInTx(
            tx,
            { organizationId, vaultId },
            key,
            userId,
          );
        },
        [],
        tx,
      ),
    (itemId) => ({
      organizationId,
      workspaceId: vaultId,
      userId,
      userEmail,
      action: AUDIT_ACTIONS.CREATE,
      service: AUDIT_SERVICES.SECRET,
      source: AUDIT_SOURCE.API,
      metadata: { itemId, name: TEST_KEY_NAME, seeded: true },
    }),
  );
};
