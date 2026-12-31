import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consentFailure,
  initProductEvents,
  vaultOriginOf,
} from "../providers/hooks/product-events";
import { ServiceError } from "./errors";
import {
  SAVE_FAILED,
  keyConnecting,
  serviceConnectReport,
} from "./service-connect-report";

const events = {
  vaultCreated: vi.fn(),
  serviceConnected: vi.fn(),
  serviceReconnected: vi.fn(),
  serviceConnectFailed: vi.fn(),
};
const attempt = { userId: "u", vaultId: "v", service: { app: "github" } };

beforeEach(() => {
  vi.clearAllMocks();
  initProductEvents(events);
});
afterEach(() => initProductEvents(null));

describe("serviceConnectReport", () => {
  it("reports a step that throws, and passes the error on", async () => {
    const err = new Error("details nobody may see");
    await expect(
      serviceConnectReport(attempt).during(SAVE_FAILED, () => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(events.serviceConnectFailed).toHaveBeenCalledExactlyOnceWith(
      attempt,
      SAVE_FAILED,
    );
  });

  it("dates a new service before it was saved, whatever came after", async () => {
    vi.useFakeTimers({ now: 1_000 });
    try {
      const report = serviceConnectReport(attempt);
      await report.during(SAVE_FAILED, () => vi.setSystemTime(2_000));
      // The save: an agent can use the service from 3_000 on.
      await report.during(SAVE_FAILED, () => vi.setSystemTime(3_000));
      vi.setSystemTime(9_000);
      report.connected();
    } finally {
      vi.useRealTimers();
    }
    expect(events.serviceConnected).toHaveBeenCalledExactlyOnceWith(
      attempt,
      new Date(2_000),
    );
  });

  it("a malformed request is not a try", async () => {
    await expect(
      serviceConnectReport(attempt).during(SAVE_FAILED, async () => {
        throw new ServiceError("BAD_REQUEST", "Name is required");
      }),
    ).rejects.toThrow();
    expect(events.serviceConnectFailed).not.toHaveBeenCalled();
  });

  it.each([null, { ...attempt, userId: null }])(
    "says nothing for %j",
    async (nobody) => {
      const report = serviceConnectReport(nobody);
      report.connected();
      report.reconnected();
      report.failed(SAVE_FAILED);
      expect(await report.during(SAVE_FAILED, () => 7)).toBe(7);
      expect(events.serviceConnected).not.toHaveBeenCalled();
      expect(events.serviceReconnected).not.toHaveBeenCalled();
      expect(events.serviceConnectFailed).not.toHaveBeenCalled();
    },
  );

  it("passes on only the standard consent codes", () => {
    expect(consentFailure("access_denied").code).toBe("access_denied");
    expect(consentFailure("ada@example.com said no").code).toBe(
      "provider_error",
    );
  });

  it("names a key by its provider or its host, and a vault by who made it", () => {
    expect(
      keyConnecting({ type: "openai", hostPattern: "api.openai.com" }),
    ).toEqual({ app: "openai" });
    expect(keyConnecting({ type: "generic", hostPattern: "h" })).toEqual({
      host: "h",
    });
    expect(vaultOriginOf({})).toBe("dashboard");
    expect(vaultOriginOf({ permissions: [] })).toBe("api");
  });
});
