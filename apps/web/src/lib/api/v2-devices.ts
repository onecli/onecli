import type { z } from "zod";
import type {
  deviceSchema,
  renameDeviceBodySchema,
} from "@onecli/api/lib/openapi/devices";
import { v2Delete, v2Page, v2Patch, type V2Page } from "./v2-client";

/**
 * `/v2/me/devices`: the signed-in person's devices, each made by
 * `onecli login` and holding one device key. From the browser, with no
 * organization named, the list spans every organization the person is in.
 */
export type Device = z.infer<typeof deviceSchema>;
export type DeviceStatus = Device["status"];
export type RenameDevice = z.input<typeof renameDeviceBodySchema>;

const deviceUrl = (id: string) => `/me/devices/${encodeURIComponent(id)}`;

/** One page of the person's devices, newest first. `limit`: the page size,
 *  the API's own default when left out. */
export const listDevices = (
  cursor: string | null = null,
  limit?: number,
): Promise<V2Page<Device>> =>
  v2Page<Device>("/me/devices", {
    cursor: cursor ?? undefined,
    limit: limit === undefined ? undefined : String(limit),
  });

/** Renames a device. */
export const renameDevice = (id: string, body: RenameDevice): Promise<Device> =>
  v2Patch<Device>(deviceUrl(id), body);

/** Signs a device out: its key is revoked, its agent sessions end, and the
 *  device is removed (204). */
export const signOutDevice = (id: string): Promise<void> =>
  v2Delete(deviceUrl(id));

/** Signs out every one of the person's devices (204). */
export const signOutAllDevices = (): Promise<void> => v2Delete("/me/devices");
