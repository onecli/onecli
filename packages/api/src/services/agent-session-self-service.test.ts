import { describe, expect, it } from "vitest";
import { allowsOf } from "./agent-session-self-service";
import { TOOL_CLASSES } from "./permission-service";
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
    granted: true,
    usable: true,
    meets: tools?.[cls] ?? null,
    fallsTo: cls === "read" ? "otherReads" : "otherWrites",
  })),
  notGranted: [],
  ungranted: [],
  grantSetAtApp: false,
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

  // The connection holds no permission for the tool: the app refuses it
  // whatever its level, so the agent is not told it works.
  it("leaves out a tool the connection holds no permission for", () => {
    const all = levels(
      { read: "allow", write: "ask" },
      { reads: "allow", writes: "never" },
    );
    const holding = (...held: string[]): ServicePermissions => ({
      ...all,
      tools: all.tools.map((tool) => ({
        ...tool,
        granted: held.includes(tool.class),
        usable: held.includes(tool.class),
      })),
      ungranted: TOOL_CLASSES.filter((cls) => !held.includes(cls)),
    });
    expect(allowsOf(holding("read", "write"), "gmail")).toEqual({
      allows: ["read", "write"],
      needsApproval: true,
    });
    expect(allowsOf(holding("read"), "gmail")).toEqual({
      allows: ["read"],
      needsApproval: false,
    });
    // None of them: its other requests are not the agent's to make either.
    expect(allowsOf(holding(), "gmail")).toEqual({
      allows: [],
      needsApproval: false,
    });
    // Nor are the other writes of one that was only given reads.
    expect(
      allowsOf({ ...holding("read"), otherWrites: "allow" }, "gmail"),
    ).toEqual({ allows: ["read"], needsApproval: false });
  });

  // Calendar's free/busy lookup is a read sent as a POST, so a connection
  // that only reads still waits where other writes ask.
  it("says a call may wait when only the level of a side it was not given asks", () => {
    const readOnly: ServicePermissions = {
      ...levels(
        { read: "allow", write: "allow" },
        { reads: "allow", writes: "ask" },
      ),
      ungranted: ["write"],
    };
    readOnly.tools = readOnly.tools.map((tool) => ({
      ...tool,
      granted: tool.class === "read",
      usable: tool.class === "read",
    }));
    expect(allowsOf(readOnly, "google-calendar")).toEqual({
      allows: ["read"],
      needsApproval: true,
    });
    // Given nothing at all, no call works, so none is worth a wait.
    expect(
      allowsOf(
        {
          ...readOnly,
          tools: readOnly.tools.map((tool) => ({
            ...tool,
            granted: false,
            usable: false,
          })),
          ungranted: ["read", "write"],
        },
        "google-calendar",
      ),
    ).toEqual({ allows: [], needsApproval: false });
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
