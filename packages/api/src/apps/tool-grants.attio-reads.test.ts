import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

// Attio's reads only: its writes are tested in a file of their own.

/** What the app expects of a full grant, as `/v2/self` reports it. */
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

const READS = (getAppPermissionDefinition("attio")?.groups ?? [])
  .filter((group) => group.category === "read")
  .flatMap((group) => group.tools.map((tool) => tool.id));

/** The reads a grant hides, sorted. */
const hiddenReads = (scopes: readonly string[] | null | undefined) => {
  const out = ungrantedTools("attio", scopes);
  return READS.filter((tool) => out.has(tool)).sort();
};

const without = (scope: string) => FULL.filter((s) => s !== scope);

const RECORDS = ["get_record", "list_records"];
const NOTES = ["get_note", "list_notes"];
const TASKS = ["get_task", "list_tasks"];

/** The reads each scope hides when it alone is missing, by Attio's pages. */
const HIDDEN_WITHOUT: Record<string, string[]> = {
  "record_permission:read-write": [...RECORDS, ...NOTES, ...TASKS],
  "object_configuration:read-write": [
    ...RECORDS,
    ...NOTES,
    ...TASKS,
    "get_object",
    "list_objects",
  ],
  "list_entry:read-write": ["list_entries"],
  "list_configuration:read-write": ["get_list", "list_entries", "list_lists"],
  "note:read-write": NOTES,
  "task:read-write": TASKS,
  "webhook:read-write": ["get_webhook", "list_webhooks"],
  "user_management:read": [
    ...TASKS,
    "get_workspace_member",
    "list_workspace_members",
  ],
  // A thread's comments are read with the comments view.
  "comment:read-write": ["list_comments"],
  // No read of the catalog is of files, meetings or recordings.
  "file:read-write": [],
  "meeting:read-write": [],
  "call_recording:read": [],
};

describe("Attio's reads, by the scopes Attio's page for each call requires", () => {
  it("has the 17 reads of the catalog", () => {
    expect(READS).toHaveLength(17);
  });

  it("hides none when the grant holds all the app expects", () => {
    expect(hiddenReads(FULL)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(hiddenReads([])).toEqual([]);
    expect(hiddenReads(null)).toEqual([]);
    expect(hiddenReads(undefined)).toEqual([]);
  });

  it("covers every scope the app expects", () => {
    expect(Object.keys(HIDDEN_WITHOUT).sort()).toEqual([...FULL].sort());
  });

  it.each(Object.entries(HIDDEN_WITHOUT))(
    "without %s alone: hides exactly the reads that need it",
    (scope, tools) => {
      expect(hiddenReads(without(scope))).toEqual([...tools].sort());
    },
  );

  it("keeps every read for a token that holds only the read forms", () => {
    const readOnly = FULL.map((scope) =>
      scope.replace(/:read-write$/, ":read"),
    );
    expect(readOnly.every((scope) => scope.endsWith(":read"))).toBe(true);
    expect(hiddenReads(readOnly)).toEqual([]);
  });

  it("reads a grant as one space-joined entry, as Attio reports it", () => {
    expect(hiddenReads([FULL.join(" ")])).toEqual([]);
    expect(hiddenReads([without("note:read-write").join(" ")])).toEqual(NOTES);
  });

  it("a read needs every scope of its page at once", () => {
    // A task: the tasks permission, records, their objects and the members.
    const task = [
      "task:read",
      "record_permission:read",
      "object_configuration:read",
      "user_management:read",
    ];
    expect(hiddenReads(task)).not.toContain("list_tasks");
    for (const scope of task) {
      const hidden = hiddenReads(task.filter((s) => s !== scope));
      expect(hidden, scope).toContain("list_tasks");
      expect(hidden, scope).toContain("get_task");
    }
  });

  it("only the records permission: no record, since its object is not readable", () => {
    const hidden = hiddenReads(["record_permission:read-write"]);
    expect(hidden).toEqual(READS.filter((tool) => tool !== "self").sort());
  });

  it("leaves no read to its class", () => {
    const own = toolScopesOf("attio")?.tools ?? {};
    expect(READS.filter((tool) => !(tool in own))).toEqual([]);
  });

  // Attio asks no scope of the call that says whose token it is.
  it.each([
    [["record_permission:read", "object_configuration:read"]],
    [["comment:read"]],
    [["file:read"]],
    [["some:scope-attio-adds-later"]],
  ])("keeps `self` whatever the token holds: %j", (scopes) => {
    expect(hiddenReads(scopes)).not.toContain("self");
  });

  // A token given only views holds none of the expected scopes as written,
  // and still reads comments with the comments view.
  it.each([[["comment:read"]], [["comment:read-write"]]])(
    "keeps `list_comments` with %j",
    (scopes) => {
      expect(hiddenReads(scopes)).not.toContain("list_comments");
    },
  );

  it("hides `list_comments` without a comments permission", () => {
    expect(hiddenReads(["record_permission:read"])).toContain("list_comments");
  });

  it("names under each missing permission the reads that wait on it", () => {
    for (const [scope, tools] of Object.entries(HIDDEN_WITHOUT)) {
      const missing = missingPermissionTools("attio", without(scope));
      // No tool waits on files, meetings or call recordings, and the
      // sign-in has nothing to tick: nothing is said when one is not held.
      const said = /^(file|meeting|call_recording):/.test(scope) ? [] : [scope];
      expect(missing.map((p) => p.scope)).toEqual(said);
      expect(
        (missing[0]?.tools ?? []).filter((tool) => READS.includes(tool)).sort(),
        scope,
      ).toEqual([...tools].sort());
    }
  });

  it("names a read that needs several missing permissions under each", () => {
    const missing = missingPermissionTools(
      "attio",
      FULL.filter(
        (s) => s !== "note:read-write" && s !== "record_permission:read-write",
      ),
    );
    expect(missing.map((p) => p.scope)).toEqual([
      "record_permission:read-write",
      "note:read-write",
    ]);
    for (const { tools } of missing) expect(tools).toContain("list_notes");
    // A record does not wait on the notes permission.
    expect(missing[1]?.tools).not.toContain("list_records");
    expect(missing[0]?.tools).toContain("list_records");
  });
});
