import { apiModule } from "./api.js";
import type { Cx } from "./scenario.js";

/**
 * Identities, as the API makes them.
 *
 * A vault's identity, its auth key, a pause and a delete are written by the
 * API's own services (`createIdentityInTx`, `createAuthKeyInTx`,
 * `changeIdentityInTx`, `deleteIdentityInTx`) inside a transaction of the
 * scenario's own database, so the rows the gateway reads are the rows the
 * product writes.
 *
 * One row is written by hand: a person's computer. Only the browser
 * approval of `onecli login` makes one, and this suite does not sign in.
 *
 * Nothing here tells the gateway. The API does that after its write, and a
 * scenario decides for itself whether the gateway is told.
 */

/** Who an identity belongs to: a vault, or a person (their computer). */
export type IdentityOwner =
  | { readonly vault: string }
  | { readonly person: string };

/** The API's identity and auth key services, on the scenario's database. */
const services = (cx: Cx) =>
  apiModule(cx, async () => ({
    identities: await import("@onecli/api/services/identity-service"),
    authKeys: await import("@onecli/api/services/auth-key-service"),
  }));

/** An identity of the scenario's organization, on and not deleted. Returns
 * its id. */
export const addIdentity = async (
  cx: Cx,
  owner: IdentityOwner,
  name: string,
): Promise<string> => {
  if ("person" in owner) {
    const made = await cx.db.prisma.identity.create({
      data: { organizationId: cx.ids.org, userId: owner.person, name },
      select: { id: true },
    });
    return made.id;
  }
  const { identities } = await services(cx);
  const made = await cx.db.prisma.$transaction((tx) =>
    identities.createIdentityInTx(tx, {
      organizationId: cx.ids.org,
      vaultId: owner.vault,
      name,
      description: null,
      createdByUserId: cx.ids.starter,
      createdByKeyId: null,
    }),
  );
  return made.id;
};

export interface MadeAuthKey {
  readonly id: string;
  /** The whole `oc_auth_` key. Stored hashed, never as it is. */
  readonly token: string;
}

/** A live auth key of `identityId`, good for a day. */
export const addAuthKey = async (
  cx: Cx,
  identityId: string,
): Promise<MadeAuthKey> => {
  const { authKeys } = await services(cx);
  const made = await cx.db.prisma.$transaction((tx) =>
    authKeys.createAuthKeyInTx(tx, {
      identity: { id: identityId, organizationId: cx.ids.org },
      name: `${identityId}-key`,
      expiresAt: new Date(Date.now() + 86_400_000),
      createdByUserId: cx.ids.starter,
      createdByKeyId: null,
    }),
  );
  return { id: made.key.id, token: made.token };
};

/** Pause an identity, or turn it on again. */
export const setIdentityPaused = async (
  cx: Cx,
  identityId: string,
  paused: boolean,
): Promise<void> => {
  const { identities } = await services(cx);
  await cx.db.prisma.$transaction((tx) =>
    identities.changeIdentityInTx(
      tx,
      { id: identityId, organizationId: cx.ids.org },
      { paused },
      new Date(),
    ),
  );
};

/** Delete an identity: its auth keys are revoked and its sessions ended. */
export const deleteIdentity = async (
  cx: Cx,
  identityId: string,
): Promise<void> => {
  const { identities } = await services(cx);
  await cx.db.prisma.$transaction((tx) =>
    identities.deleteIdentityInTx(
      tx,
      { id: identityId, organizationId: cx.ids.org },
      new Date(),
    ),
  );
};
