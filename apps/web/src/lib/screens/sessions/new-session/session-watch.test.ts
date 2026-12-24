import { describe, expect, it } from "vitest";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { aSessionSummary } from "../session-fixtures";
import {
  arrivedSession,
  baselineOf,
  firstCallOf,
  livePhase,
  type ArrivalMatch,
} from "./session-watch";

const startedBy = (
  kind: "device" | "machine" | null,
): AgentSessionSummary["startedBy"] => ({
  via: kind ? "identity" : "dashboard",
  person: "Dana Levi",
  keyName: null,
  yourKey: null,
  identity: kind
    ? { id: "i1", name: "x", kind, paused: false, deleted: false }
    : null,
  mcpApp: null,
});

const row = (
  id: string,
  createdAt: string,
  kind: "device" | "machine" | null,
  provider: string | null = null,
) => aSessionSummary({ id, createdAt, provider, startedBy: startedBy(kind) });

describe("arrivedSession", () => {
  const before = [row("s1", "2026-12-16T10:00:00.000Z", "device")];
  const baseline = baselineOf(before);

  it("is the new session started the way the step waits for", () => {
    const rows = [row("s2", "2026-12-16T10:05:00.000Z", "device"), ...before];
    expect(
      arrivedSession(rows, baseline, {
        starter: "device",
        provider: null,
        machineName: null,
      })?.id,
    ).toBe("s2");
  });

  it("is never one that was there when the wait began", () => {
    expect(
      arrivedSession(before, baseline, {
        starter: "device",
        provider: null,
        machineName: null,
      }),
    ).toBeNull();
  });

  it("is never one older than the newest that was there", () => {
    const rows = [row("s0", "2026-12-16T09:00:00.000Z", "device"), ...before];
    expect(
      arrivedSession(rows, baseline, {
        starter: "device",
        provider: null,
        machineName: null,
      }),
    ).toBeNull();
  });

  it("skips one started by something else, or somewhere else", () => {
    const rows = [
      row("s2", "2026-12-16T10:05:00.000Z", null),
      row("s3", "2026-12-16T10:05:00.000Z", "machine", "e2b"),
      row("s4", "2026-12-16T10:05:00.000Z", "device", "daytona"),
      row("s5", "2026-12-16T10:05:00.000Z", "device", "e2b"),
    ];
    expect(
      arrivedSession(rows, baseline, {
        starter: "device",
        provider: "e2b",
        machineName: null,
      })?.id,
    ).toBe("s5");
    expect(
      arrivedSession(rows, baseline, {
        starter: "machine",
        provider: "e2b",
        machineName: null,
      })?.id,
    ).toBe("s3");
  });

  it("takes any new one when there was none before", () => {
    const rows = [row("s1", "2026-12-16T10:00:00.000Z", "machine")];
    expect(
      arrivedSession(rows, baselineOf([]), {
        starter: "machine",
        provider: null,
        machineName: null,
      })?.id,
    ).toBe("s1");
  });

  it("takes only the person's own device's session, when their devices are known", () => {
    const device = (id: string, deviceId: string) =>
      aSessionSummary({
        id,
        createdAt: "2026-12-16T10:05:00.000Z",
        startedBy: {
          ...startedBy("device"),
          identity: {
            id: deviceId,
            name: "laptop",
            kind: "device",
            paused: false,
            deleted: false,
          },
        },
      });
    // A teammate's session is the newest: it is not the person's.
    const rows = [device("s3", "theirs"), device("s2", "mine"), ...before];
    const match: ArrivalMatch = {
      starter: "device",
      provider: null,
      machineName: null,
    };
    expect(arrivedSession(rows, baseline, match, new Set(["mine"]))?.id).toBe(
      "s2",
    );
    expect(arrivedSession(rows, baseline, match, new Set())).toBeNull();
    // Unknown devices: any device's session is the hint.
    expect(arrivedSession(rows, baseline, match, null)?.id).toBe("s3");
  });
});

describe("arrivedSession, for a server's sessions", () => {
  const machineRow = (id: string, name: string) =>
    aSessionSummary({
      id,
      createdAt: "2026-12-16T10:05:00.000Z",
      startedBy: {
        ...startedBy("machine"),
        identity: {
          id: `m-${id}`,
          name,
          kind: "machine",
          paused: false,
          deleted: false,
        },
      },
    });

  it("is one started by the step's machine, whatever its provider label", () => {
    const rows = [
      machineRow("s1", "ci-runner"),
      machineRow("s2", "Docker containers"),
    ];
    expect(
      arrivedSession(rows, baselineOf([]), {
        starter: "machine",
        provider: null,
        machineName: "Docker containers",
      })?.id,
    ).toBe("s2");
  });

  it("is none while only another machine starts sessions", () => {
    expect(
      arrivedSession([machineRow("s1", "ci-runner")], baselineOf([]), {
        starter: "machine",
        provider: null,
        machineName: "E2B sandboxes",
      }),
    ).toBeNull();
  });
});

describe("firstCallOf", () => {
  it("has not called while there is no request", () => {
    expect(firstCallOf([])).toEqual({ called: false, serviceId: null });
  });

  it("has called, with no credential, on a request that used none", () => {
    expect(firstCallOf([{ result: "allowed", serviceIds: [] }])).toEqual({
      called: true,
      serviceId: null,
    });
  });

  it("names the oldest allowed request's service, the page being newest first", () => {
    expect(
      firstCallOf([
        { result: "allowed", serviceIds: ["svc2"] },
        { result: "blocked", serviceIds: ["svc3"] },
        { result: "allowed", serviceIds: ["svc1"] },
      ]),
    ).toEqual({ called: true, serviceId: "svc1" });
  });

  it("counts an approved request that carried a credential", () => {
    expect(
      firstCallOf([
        { result: "allowed", serviceIds: [] },
        { result: "approval", serviceIds: ["svc1"] },
      ]),
    ).toEqual({ called: true, serviceId: "svc1" });
  });
});

describe("livePhase", () => {
  it("works once a credential was added, whatever else", () => {
    expect(
      livePhase({ connected: false, credited: true, watching: false }),
    ).toBe("works");
  });

  it("is connected, waiting, or resting once it stops asking", () => {
    expect(
      livePhase({ connected: true, credited: false, watching: false }),
    ).toBe("connected");
    expect(
      livePhase({ connected: false, credited: false, watching: true }),
    ).toBe("waiting");
    expect(
      livePhase({ connected: false, credited: false, watching: false }),
    ).toBe("resting");
  });
});
