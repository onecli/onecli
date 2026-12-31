import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

// The scopes the app is set up with at Attio, as `GET /v2/self` returns
// them in `scope` (one string, split on spaces).
const FULL = [
  "record_permission:read-write",
  "object_configuration:read-write",
  "list_entry:read-write",
  "list_configuration:read-write",
  "note:read-write",
  "task:read-write",
  "comment:read-write",
  "file:read-write",
  "webhook:read-write",
  "user_management:read",
  "meeting:read-write",
  "call_recording:read",
];

const without = (...scopes: string[]) =>
  FULL.filter((scope) => !scopes.includes(scope));

/** Attio's tools that write, in catalog order. */
const WRITES = (getAppPermissionDefinition("attio")?.groups ?? [])
  .filter((group) => group.category === "write")
  .flatMap((group) => group.tools.map((tool) => tool.id));

/** The writes a grant hides, sorted. */
const hiddenWrites = (scopes: string[] | null | undefined) => {
  const out = ungrantedTools("attio", scopes);
  return WRITES.filter((tool) => out.has(tool)).sort();
};

const RECORDS = [
  "create_record",
  "upsert_record",
  "update_record",
  "delete_record",
];
const ENTRIES = [
  "create_list_entry",
  "upsert_list_entry",
  "update_list_entry",
  "delete_list_entry",
];
const WEBHOOKS = ["create_webhook", "update_webhook", "delete_webhook"];

describe("Attio's writes, by the scopes Attio lists for each call", () => {
  it("has a line for each of the 17 writes, and only tools the app has", () => {
    expect(WRITES).toHaveLength(17);
    const lines = toolScopesOf("attio")?.tools ?? {};
    for (const tool of WRITES) expect(lines[tool], tool).toBeDefined();
  });

  it("hides none when the token holds all the app is set up with", () => {
    expect(hiddenWrites(FULL)).toEqual([]);
    // As one joined entry, the way Attio answers.
    expect(hiddenWrites([FULL.join(" ")])).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(hiddenWrites([])).toEqual([]);
    expect(hiddenWrites(null)).toEqual([]);
    expect(hiddenWrites(undefined)).toEqual([]);
  });

  // Each scope missing alone, with what Attio's pages say then stops.
  it.each<[string, string[]]>([
    // Records are written with it, and a note or a task views the record.
    [
      "record_permission:read-write",
      [...RECORDS, "create_note", "create_task", "update_task"],
    ],
    // Every call on a record, a note or a task views the object.
    [
      "object_configuration:read-write",
      [...RECORDS, "create_note", "create_task", "update_task"],
    ],
    ["list_entry:read-write", ENTRIES],
    ["list_configuration:read-write", ENTRIES],
    ["note:read-write", ["create_note", "delete_note"]],
    ["task:read-write", ["create_task", "update_task", "delete_task"]],
    ["comment:read-write", ["create_comment"]],
    ["webhook:read-write", WEBHOOKS],
    // A task is assigned to members.
    ["user_management:read", ["create_task", "update_task"]],
    // No write here is on a file, a meeting or a recording.
    ["file:read-write", []],
    ["meeting:read-write", []],
    ["call_recording:read", []],
  ])("without %s", (scope, tools) => {
    expect(hiddenWrites(without(scope))).toEqual([...tools].sort());
  });

  it("keeps a write whose view is held as `:read` only", () => {
    expect(
      hiddenWrites([
        ...without(
          "object_configuration:read-write",
          "list_configuration:read-write",
        ),
        "object_configuration:read",
        "list_configuration:read",
      ]),
    ).toEqual([]);
    // A record viewed but not written: the note and the tasks stay.
    expect(
      hiddenWrites([
        ...without("record_permission:read-write"),
        "record_permission:read",
      ]),
    ).toEqual([...RECORDS].sort());
  });

  it("loses every write to a token that holds only the `:read` forms", () => {
    const readOnly = FULL.map((scope) =>
      scope.replace(/:read-write$/, ":read"),
    );
    // Every one of the 17 needs a `:read-write` of its own.
    expect(hiddenWrites(readOnly)).toEqual([...WRITES].sort());
  });

  it("deletes a note or a task with its own scope and nothing else", () => {
    const hidden = hiddenWrites([
      "note:read-write",
      "task:read-write",
      "comment:read-write",
    ]);
    const stay = WRITES.filter((tool) => !hidden.includes(tool)).sort();
    expect(stay).toEqual(["create_comment", "delete_note", "delete_task"]);
  });

  it("names a write under every missing permission it needs", () => {
    const missing = missingPermissionTools(
      "attio",
      without("record_permission:read-write", "task:read-write"),
    );
    const writesUnder = (scope: string) =>
      (missing.find((p) => p.scope === scope)?.tools ?? [])
        .filter((tool) => WRITES.includes(tool))
        .sort();
    expect(missing.map((p) => p.scope)).toEqual([
      "record_permission:read-write",
      "task:read-write",
    ]);
    expect(writesUnder("record_permission:read-write")).toEqual(
      [...RECORDS, "create_note", "create_task", "update_task"].sort(),
    );
    // Creating and updating a task wait on both, deleting on this one.
    expect(writesUnder("task:read-write")).toEqual([
      "create_task",
      "delete_task",
      "update_task",
    ]);
  });
});
