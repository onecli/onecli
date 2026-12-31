import { describe, expect, it } from "vitest";
import type { Usage } from "@/lib/api/v2-usage";
import { usageTiles } from "./usage-tiles";

const DAYS = ["2026-12-08", "2026-12-09", "2026-12-10"];

const usageOf = (counts: number[]): Usage => ({
  days: 30,
  total: counts.reduce((sum, count) => sum + count, 0),
  byDay: DAYS.map((date, i) => ({
    date,
    count: counts[i] ?? 0,
    byResult: { allowed: 0, approval: 0, blocked: 0 },
  })),
  byVault: [],
  bySession: [
    { sessionId: "s1", sessionName: "Prod bot", count: 1 },
    { sessionId: "s2", sessionName: null, count: 1 },
  ],
  byResult: [
    { result: "allowed", count: 449 },
    { result: "blocked", count: 51 },
  ],
  byService: [],
  extra: {},
});

const captions = (usage: Usage) =>
  usageTiles(usage).map(({ caption, value }) => [caption, value]);

describe("usageTiles", () => {
  it("counts today in the middle tile once there are older requests", () => {
    expect(captions(usageOf([300, 0, 200]))).toEqual([
      ["Requests · since 8 Dec", "500"],
      ["Requests today (UTC)", "200"],
      ["Allowed · 51 blocked", "89.8%"],
    ]);
  });

  it("counts the sessions instead when every request is today's, so no tile repeats another", () => {
    const [first, middle] = usageTiles(usageOf([0, 0, 500]));
    expect(first?.value).toBe("500");
    expect(middle).toMatchObject({
      key: "sessions",
      value: "2",
      caption: "Agent sessions",
    });
    // It still opens the log over the requests it sums up.
    expect(middle?.log).toEqual(first?.log);
  });

  it("reads a share as one number, the sign beside it", () => {
    expect(usageTiles(usageOf([500]))[2]?.value).toBe("89.8%");
  });
});
