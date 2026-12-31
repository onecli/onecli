import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { keyGrantOf } from "./missing-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

const CHECKED = "pagerduty:checked";
const CHANGES = [CHECKED, "pagerduty:write"];
const VIEW_ONLY = [CHECKED];

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition("pagerduty")?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const reads = toolsOf("read");
const writes = toolsOf("write");

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("pagerduty", scopes);
  return [...reads, ...writes].filter((tool) => !out.has(tool)).sort();
};

describe("PagerDuty, by the role of a user key's person", () => {
  it("the table's entries are the app's", () => {
    const grant = keyGrantOf("pagerduty");
    expect(grant?.checked).toBe(CHECKED);
    expect(grant?.permissions.map((p) => p.scope)).toEqual(["pagerduty:write"]);
    expect(toolScopesOf("pagerduty")).toEqual({
      read: [CHECKED],
      write: ["pagerduty:write"],
    });
  });

  it("has the writes the rule is about", () => {
    expect(writes).toEqual([
      "create_incident",
      "update_incident",
      "add_incident_note",
      "add_responders",
      "send_status_update",
      "snooze_incident",
      "merge_incidents",
      "manage_alerts",
      "manage_maintenance_windows",
      "manage_schedule_overrides",
      "manage_services",
      "create_change_event",
    ]);
    // The analytics reads are POSTs, and stay reads.
    expect(reads).toContain("read_analytics");
  });

  it("a role that changes things keeps every tool", () => {
    expect(ungrantedTools("pagerduty", CHANGES).size).toBe(0);
    expect(missingPermissionTools("pagerduty", CHANGES)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known: an account key", () => {
    for (const grant of [[], null, undefined])
      expect(ungrantedTools("pagerduty", grant).size).toBe(0);
    expect(missingPermissionTools("pagerduty", [])).toEqual([]);
    // Without the checked mark an entry says nothing.
    expect(ungrantedTools("pagerduty", ["something"]).size).toBe(0);
  });

  // A Stakeholder "can view objects but cannot make modifications".
  it("a Stakeholder's key: every read, no write", () => {
    expect([...ungrantedTools("pagerduty", VIEW_ONLY)].sort()).toEqual(
      [...writes].sort(),
    );
    expect(usable(VIEW_ONLY)).toEqual([...reads].sort());
  });

  it("names Make changes as missing, with every write it would add", () => {
    expect(missingPermissionTools("pagerduty", VIEW_ONLY)).toEqual([
      {
        scope: "pagerduty:write",
        name: "Make changes",
        description: "Act on incidents and change services and schedules",
        tools: writes,
      },
    ]);
  });
});
