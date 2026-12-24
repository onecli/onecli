import { describe, expect, it } from "vitest";
import { allowsOf } from "./agent-session-self-service";
import type { PermissionLevel, ServicePermissions } from "./permission-service";

type Level = PermissionLevel | null;

/** An app's levels: its one reading tool, its one writing tool, the rest. */
const levels = (
  tools: { read: Level; write: Level } | null,
  others: { reads: Level; writes: Level },
): ServicePermissions => ({
  // Not what decides: `otherReads` and `otherWrites` are.
  service: null,
  otherReads: others.reads,
  otherWrites: others.writes,
  otherSplit: others.reads !== others.writes,
  tools: (tools ? (["read", "write"] as const) : []).map((cls) => ({
    tool: `a_${cls}`,
    name: cls,
    description: "",
    class: cls,
    level: tools?.[cls] ?? null,
  })),
});

describe("allowsOf", () => {
  it.each<[string, ServicePermissions, ReturnType<typeof allowsOf>]>([
    [
      "every call allowed",
      levels(
        { read: "allow", write: "allow" },
        { reads: "allow", writes: "allow" },
      ),
      { allows: ["read", "write"], needsApproval: false },
    ],
    [
      "one tool that asks",
      levels(
        { read: "allow", write: "ask" },
        { reads: "allow", writes: "allow" },
      ),
      { allows: ["read", "write"], needsApproval: true },
    ],
    [
      "tools that are allowed, and other writes that ask",
      levels(
        { read: "allow", write: "allow" },
        { reads: "allow", writes: "ask" },
      ),
      { allows: ["read", "write"], needsApproval: true },
    ],
    [
      "tools that are never used, and other reads that are allowed",
      levels(
        { read: "never", write: "never" },
        { reads: "allow", writes: "never" },
      ),
      { allows: ["read"], needsApproval: false },
    ],
    [
      "nothing set",
      levels({ read: null, write: null }, { reads: null, writes: null }),
      { allows: [], needsApproval: false },
    ],
  ])("an app with %s", (_what, permissions, expected) => {
    expect(allowsOf(permissions, "github")).toEqual(expected);
  });

  it.each<[Level, ReturnType<typeof allowsOf>]>([
    ["allow", { allows: ["read", "write"], needsApproval: false }],
    ["ask", { allows: ["read", "write"], needsApproval: true }],
    ["never", { allows: [], needsApproval: false }],
    [null, { allows: [], needsApproval: false }],
  ])("a key at %s, which has no tools", (level, expected) => {
    expect(
      allowsOf(levels(null, { reads: level, writes: level }), null),
    ).toEqual(expected);
  });

  // Every statement on a database is one of its tools, so the other levels
  // hold nothing there.
  it("a database, by its tools alone", () => {
    expect(
      allowsOf(
        levels(
          { read: "allow", write: "never" },
          { reads: "ask", writes: "ask" },
        ),
        "postgres",
      ),
    ).toEqual({ allows: ["read"], needsApproval: false });
  });
});
