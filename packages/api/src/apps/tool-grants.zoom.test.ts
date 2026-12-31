import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { setAtProvider } from "./missing-permissions";
import {
  missingPermissionTools,
  reportedMissingPermissions,
  ungrantedTools,
  toolScopesOf,
} from "./tool-grants";

// As Zoom returns them in the token answer's `scope`, split on spaces.
const ALL = [
  "user:read:user",
  "meeting:read:list_meetings",
  "meeting:read:meeting",
  "meeting:write:meeting",
  "meeting:update:meeting",
  "meeting:delete:meeting",
  "cloud_recording:read:list_user_recordings",
  "cloud_recording:read:list_recording_files",
];

/** The one tool each scope the app asks for is for, per Zoom's reference. */
const TOOL_OF: Record<string, string> = {
  "user:read:user": "get_user",
  "meeting:read:list_meetings": "list_meetings",
  "meeting:read:meeting": "get_meeting",
  "meeting:write:meeting": "create_meeting",
  "meeting:update:meeting": "update_meeting",
  "meeting:delete:meeting": "delete_meeting",
  "cloud_recording:read:list_user_recordings": "list_recordings",
  "cloud_recording:read:list_recording_files": "get_recording_files",
};

const toolsOf = (provider: string, category: "read" | "write") =>
  (getAppPermissionDefinition(provider)?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const all = [...toolsOf("zoom", "read"), ...toolsOf("zoom", "write")];

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("zoom", scopes);
  return all.filter((tool) => !out.has(tool)).sort();
};

const without = (scope: string) => ALL.filter((s) => s !== scope);

describe("Zoom, by the scope Zoom documents for each call", () => {
  it("leaves every tool when the grant holds all the app asks for", () => {
    expect(ungrantedTools("zoom", ALL).size).toBe(0);
    expect(missingPermissionTools("zoom", ALL)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(ungrantedTools("zoom", []).size).toBe(0);
    expect(ungrantedTools("zoom", null).size).toBe(0);
    expect(ungrantedTools("zoom", undefined).size).toBe(0);
    expect(missingPermissionTools("zoom", [])).toEqual([]);
  });

  it.each(Object.entries(TOOL_OF))(
    "without %s: only %s is out",
    (scope, tool) => {
      expect([...ungrantedTools("zoom", without(scope))]).toEqual([tool]);
      expect(usable(without(scope))).toEqual(
        all.filter((t) => t !== tool).sort(),
      );
    },
  );

  it.each(Object.entries(TOOL_OF))(
    "says %s alone would add %s",
    (scope, tool) => {
      const missing = missingPermissionTools("zoom", without(scope));
      expect(missing.map((p) => p.scope)).toEqual([scope]);
      expect(missing[0]?.tools).toEqual([tool]);
    },
  );

  it.each(Object.entries(TOOL_OF))("only %s: only %s works", (scope, tool) => {
    expect(usable([scope])).toEqual([tool]);
  });

  it("creating meetings does not update or delete them", () => {
    expect(
      usable([
        "user:read:user",
        "meeting:read:list_meetings",
        "meeting:write:meeting",
      ]),
    ).toEqual(["create_meeting", "get_user", "list_meetings"]);
  });

  it("names every hidden tool under the permission it waits on", () => {
    const granted = ["user:read:user"];
    const hidden = ungrantedTools("zoom", granted);
    expect([...hidden].sort()).toEqual(
      all.filter((tool) => tool !== "get_user").sort(),
    );
    const missing = missingPermissionTools("zoom", granted);
    for (const permission of missing)
      expect(permission.tools).toEqual([TOOL_OF[permission.scope]]);
    expect(missing.flatMap((p) => p.tools).sort()).toEqual([...hidden].sort());
  });

  it("an app set up with the account-wide or older scopes keeps its tools", () => {
    expect(
      usable([
        "user:read:user:admin",
        "meeting:read:list_meetings:admin",
        "meeting:read:meeting:admin",
        "meeting:write:meeting:admin",
        "meeting:update:meeting:admin",
        "meeting:delete:meeting:admin",
        "cloud_recording:read:list_user_recordings:admin",
        "cloud_recording:read:list_recording_files:admin",
      ]),
    ).toEqual([...all].sort());
    expect(
      usable(["user:read", "meeting:read", "meeting:write", "recording:read"]),
    ).toEqual([...all].sort());
    // The older read scope reads meetings and writes none.
    expect(usable(["meeting:read"])).toEqual(["get_meeting", "list_meetings"]);
  });

  // Zoom's pages list these beside the others for the two recording calls.
  it("an app set up as a master-account app keeps the recording tools", () => {
    expect(
      usable([
        "cloud_recording:read:list_user_recordings:master",
        "cloud_recording:read:list_recording_files:master",
      ]),
    ).toEqual(["get_recording_files", "list_recordings"]);
    expect(usable(["phone_recording:read:admin"])).toEqual([
      "get_recording_files",
    ]);
  });

  // The sign-in sends no scope: the Zoom app's settings decide the grant.
  it("reports nothing missing when every tool works through another form of the scope", () => {
    expect(setAtProvider("zoom")).toBe(true);
    const classic = [
      "user:read",
      "meeting:read",
      "meeting:write",
      "recording:read",
    ];
    expect(ungrantedTools("zoom", classic).size).toBe(0);
    expect(reportedMissingPermissions("zoom", classic)).toEqual([]);
  });

  it("reports only what a tool waits on, for an app set up with the older scopes", () => {
    expect(
      reportedMissingPermissions("zoom", ["user:read", "meeting:read"]).map(
        (p) => p.name,
      ),
    ).toEqual([
      "Create meetings",
      "Update meetings",
      "Delete meetings",
      "Recordings",
      "Recording files",
    ]);
  });

  it("reads a grant stored as one joined entry", () => {
    expect(ungrantedTools("zoom", [ALL.join(" ")]).size).toBe(0);
  });

  it("gives every tool of the app a line, and names only tools it has", () => {
    expect(Object.keys(toolScopesOf("zoom")?.tools ?? {}).sort()).toEqual(
      [...all].sort(),
    );
  });

  it("describes every scope a tool depends on, so its absence can be reported", () => {
    const missing = missingPermissionTools("zoom", ["openid"]);
    expect(missing.map((p) => p.scope).sort()).toEqual([...ALL].sort());
  });
});
