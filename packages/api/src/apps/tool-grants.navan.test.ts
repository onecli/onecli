import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { keyGrantOf } from "./missing-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

const CHECKED = "navan:checked";
// As Navan returns them in the token answer's `scope`, split on spaces.
const READS = ["bookings:read", "liquid:read"];
const ALL = [CHECKED, ...READS, "liquid:write"];

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition("navan")?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const reads = toolsOf("read");
const writes = toolsOf("write");

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("navan", scopes);
  return [...reads, ...writes].filter((tool) => !out.has(tool)).sort();
};

describe("Navan, by the one rule Navan states of its scopes", () => {
  it("the table's checked mark is the app's", () => {
    expect(keyGrantOf("navan")?.checked).toBe(CHECKED);
    expect(toolScopesOf("navan")?.read).toEqual([CHECKED]);
  });

  it("has the 20 reads and 6 writes the rule is about", () => {
    expect(reads).toHaveLength(20);
    expect(writes).toEqual([
      "update_transactions",
      "manage_custom_field_options",
      "manage_gl_codes",
      "update_gl_code_settings",
      "manage_gl_code_exclusions",
      "manage_tax_mappings",
    ]);
  });

  // "Limited to read-only (GET) endpoints": the rule is by method.
  it("every write is by another method than GET, and every read is a GET", () => {
    const groups = getAppPermissionDefinition("navan")?.groups ?? [];
    for (const group of groups)
      for (const tool of group.tools) {
        const methods = tool.methods ?? [tool.method];
        if (group.category === "read") expect(methods).toEqual(["GET"]);
        else expect(methods).not.toContain("GET");
      }
  });

  it("a credential with Expense: Write keeps every tool", () => {
    expect(ungrantedTools("navan", ALL).size).toBe(0);
    expect(missingPermissionTools("navan", ALL)).toEqual([]);
    // Whatever else it holds: Navan says of no read which scope it needs.
    expect(ungrantedTools("navan", [CHECKED, "liquid:write"]).size).toBe(0);
  });

  it("concludes nothing from a grant that is not known", () => {
    for (const grant of [[], null, undefined])
      expect(ungrantedTools("navan", grant).size).toBe(0);
    expect(missingPermissionTools("navan", [])).toEqual([]);
    // A connection from before the mark: its scopes say nothing.
    expect(ungrantedTools("navan", READS).size).toBe(0);
    expect(missingPermissionTools("navan", READS)).toEqual([]);
  });

  it("the default, read-only credential: every read, no write", () => {
    const grant = [CHECKED, ...READS];
    expect([...ungrantedTools("navan", grant)].sort()).toEqual(
      [...writes].sort(),
    );
    expect(usable(grant)).toEqual([...reads].sort());
  });

  it("no read is hidden for a credential with one scope", () => {
    for (const scope of READS)
      expect(usable([CHECKED, scope])).toEqual([...reads].sort());
  });

  it("names Expense: Write as missing, with the six writes it would add", () => {
    expect(missingPermissionTools("navan", [CHECKED, ...READS])).toEqual([
      {
        scope: "liquid:write",
        name: "Expense: Write",
        description:
          "Update transactions, GL codes, tax mappings and custom fields",
        tools: writes,
      },
    ]);
  });
});
