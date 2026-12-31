import type { Device } from "@/lib/api/v2-devices";

/** A signed-in device as `GET /v2/me/devices` answers, for tests. */
export const aDevice = (over: Partial<Device> = {}): Device => ({
  id: "dev1",
  name: "ada-mbp",
  organization: { id: "o1", name: "Acme" },
  agentKind: "claude",
  status: "signed_in",
  manages: true,
  signedInAt: "2026-11-30T10:00:00.000Z",
  expiresAt: "2027-02-28T10:00:00.000Z",
  lastUsedAt: null,
  liveSessionCount: 0,
  current: false,
  createdAt: "2026-11-30T10:00:00.000Z",
  ...over,
});
