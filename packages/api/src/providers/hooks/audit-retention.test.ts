import { afterEach, describe, expect, it } from "vitest";
import { auditCutoff, initAuditRetentionHooks } from "./audit-retention";

const NOW = new Date("2026-01-10T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("auditCutoff", () => {
  afterEach(() => initAuditRetentionHooks(null));

  it("reads one day without a build answer", async () => {
    expect((await auditCutoff("o", NOW)).getTime()).toBe(NOW.getTime() - DAY);
  });

  it("reads the build's days", async () => {
    initAuditRetentionHooks({ auditLogDays: async () => 30 });
    expect((await auditCutoff("o", NOW)).getTime()).toBe(
      NOW.getTime() - 30 * DAY,
    );
  });

  it("reads a wrong answer as the default, never as more", async () => {
    for (const days of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      initAuditRetentionHooks({ auditLogDays: async () => days });
      expect((await auditCutoff("o", NOW)).getTime()).toBe(NOW.getTime() - DAY);
    }
  });
});
