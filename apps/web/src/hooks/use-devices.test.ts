import { beforeEach, describe, expect, it, vi } from "vitest";
import { aDevice } from "@/lib/account/devices/device-fixtures";
import type { V2Page } from "@/lib/api/v2-client";
import type { Device } from "@/lib/api/v2-devices";
import { listAllDevices } from "./use-devices";

const devicesApi = vi.hoisted(() => ({
  listDevices:
    vi.fn<(cursor: string | null, limit?: number) => Promise<V2Page<Device>>>(),
}));
vi.mock("@/lib/api/v2-devices", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-devices")>()),
  ...devicesApi,
}));

const pageOf = (ids: string[], nextCursor: string | null): V2Page<Device> => ({
  data: ids.map((id) => aDevice({ id })),
  nextCursor,
});

describe("listAllDevices", () => {
  beforeEach(() => devicesApi.listDevices.mockReset());

  it("follows every page", async () => {
    devicesApi.listDevices
      .mockResolvedValueOnce(pageOf(["d1"], "c1"))
      .mockResolvedValueOnce(pageOf(["d2"], null));
    const devices = await listAllDevices();
    expect(devices.map((device) => device.id)).toEqual(["d1", "d2"]);
    expect(devicesApi.listDevices).toHaveBeenLastCalledWith("c1", 100);
  });

  it("fails when a page cannot be read", async () => {
    devicesApi.listDevices
      .mockResolvedValueOnce(pageOf(["d1"], "c1"))
      .mockRejectedValueOnce(new Error("down"));
    await expect(listAllDevices()).rejects.toThrow("down");
  });
});
