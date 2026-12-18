import { apiModule } from "./api.js";
import type { Cx } from "./scenario.js";

/**
 * Machine identities and devices, as the API makes them.
 *
 * Every row is written by the API's own services, inside a transaction of
 * the scenario's own database, so the rows the gateway reads are the rows
 * the product writes: a machine, its auth key, a pause and a delete
 * (`createMachineInTx`, `createAuthKeyInTx`, `changeMachineInTx`,
 * `deleteMachineInTx`), and a person's device with its device key
 * (`signInDeviceInTx`, what the browser approval of `onecli login` runs).
 *
 * Nothing here tells the gateway. The API does that after its write, and a
 * scenario decides for itself whether the gateway is told.
 */

/** The API's machine, auth key and device services, on the scenario's
 * database. */
const services = (cx: Cx) =>
  apiModule(cx, async () => ({
    machines: await import("@onecli/api/services/identity-service"),
    authKeys: await import("@onecli/api/services/auth-key-service"),
    devices: await import("@onecli/api/services/device-service"),
  }));

/** A key an identity starts sessions with: a machine's auth key, or a
 * device key. */
export interface MadeKey {
  readonly id: string;
  /** The whole key (`oc_auth_` or `oc_device_`). Stored hashed, never as
   * it is. */
  readonly token: string;
}

/** A machine identity of the scenario's vault (or of `vault`), on and not
 * deleted. Returns its id. */
export const addMachine = async (
  cx: Cx,
  name: string,
  vault: string = cx.ids.vault,
): Promise<string> => {
  const { machines } = await services(cx);
  const made = await cx.db.prisma.$transaction((tx) =>
    machines.createMachineInTx(tx, {
      organizationId: cx.ids.org,
      vaultId: vault,
      name,
      description: null,
      createdByUserId: cx.ids.starter,
      createdByKeyId: null,
    }),
  );
  return made.id;
};

/** A live auth key of the machine `machineId`, good for a day. */
export const addAuthKey = async (
  cx: Cx,
  machineId: string,
): Promise<MadeKey> => {
  const { authKeys } = await services(cx);
  const made = await cx.db.prisma.$transaction((tx) =>
    authKeys.createAuthKeyInTx(tx, {
      machine: { id: machineId, organizationId: cx.ids.org },
      name: `${machineId}-key`,
      expiresAt: new Date(Date.now() + 86_400_000),
      createdByUserId: cx.ids.starter,
      createdByKeyId: null,
    }),
  );
  return { id: made.key.id, token: made.token };
};

/** Pause a machine, or turn it on again. */
export const setMachinePaused = async (
  cx: Cx,
  machineId: string,
  paused: boolean,
): Promise<void> => {
  const { machines } = await services(cx);
  await cx.db.prisma.$transaction((tx) =>
    machines.changeMachineInTx(
      tx,
      { id: machineId, organizationId: cx.ids.org },
      { paused },
      new Date(),
    ),
  );
};

/** Delete a machine: its auth keys are revoked and its sessions ended. */
export const deleteMachine = async (
  cx: Cx,
  machineId: string,
): Promise<void> => {
  const { machines } = await services(cx);
  await cx.db.prisma.$transaction((tx) =>
    machines.deleteMachineInTx(
      tx,
      { id: machineId, organizationId: cx.ids.org },
      new Date(),
    ),
  );
};

/** A device of `person` in the scenario's organization, signed in as
 * `onecli login` signs one in, with its device key. */
export const signInDevice = async (
  cx: Cx,
  person: string,
  name: string,
): Promise<{ id: string; key: MadeKey }> => {
  const { devices } = await services(cx);
  const made = await cx.db.prisma.$transaction((tx) =>
    devices.signInDeviceInTx(
      tx,
      {
        organizationId: cx.ids.org,
        userId: person,
        deviceId: null,
        deviceName: name,
        agentKind: null,
        useOnly: false,
      },
      new Date(),
    ),
  );
  return {
    id: made.device.id,
    key: { id: made.key.id, token: made.token },
  };
};
