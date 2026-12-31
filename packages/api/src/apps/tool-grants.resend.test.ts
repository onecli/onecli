import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { keyGrantOf } from "./missing-permissions";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

const CHECKED = "resend:checked";
const FULL = [CHECKED, "resend:full_access"];
const SENDING = [CHECKED];

const toolsOf = (category: "read" | "write") =>
  (getAppPermissionDefinition("resend")?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const all = [...toolsOf("read"), ...toolsOf("write")];

/** The tools a grant leaves usable, sorted. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("resend", scopes);
  return all.filter((tool) => !out.has(tool)).sort();
};

describe("Resend, by what Resend says each kind of key can call", () => {
  it("the table's entries are the app's", () => {
    const grant = keyGrantOf("resend");
    expect(grant?.checked).toBe(CHECKED);
    expect(grant?.permissions.map((p) => p.scope)).toEqual([
      "resend:full_access",
    ]);
  });

  it("every tool in the table is in the catalog, and every catalog tool is decided", () => {
    for (const tool of Object.keys(toolScopesOf("resend")?.tools ?? {}))
      expect(all).toContain(tool);
    expect(all).toEqual([
      "get_email",
      "list_emails",
      "send_email",
      "create_batch",
    ]);
  });

  it("a Full access key keeps every tool", () => {
    expect(ungrantedTools("resend", FULL).size).toBe(0);
    expect(missingPermissionTools("resend", FULL)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    for (const grant of [[], null, undefined])
      expect(ungrantedTools("resend", grant).size).toBe(0);
    expect(missingPermissionTools("resend", [])).toEqual([]);
    // Without the checked mark an entry says nothing.
    expect(ungrantedTools("resend", ["something"]).size).toBe(0);
  });

  // "A Sending access key can call only the endpoints below": Send Email
  // and Send Batch Emails are the two of them the app has tools for.
  it("a Sending access key sends, and reads no sent email", () => {
    expect([...ungrantedTools("resend", SENDING)].sort()).toEqual([
      "get_email",
      "list_emails",
    ]);
    expect(usable(SENDING)).toEqual(["create_batch", "send_email"]);
  });

  it("names Full access as missing, with the two reads it would add", () => {
    expect(missingPermissionTools("resend", SENDING)).toEqual([
      {
        scope: "resend:full_access",
        name: "Full access",
        description: "Read sent emails and manage the account",
        tools: ["get_email", "list_emails"],
      },
    ]);
  });
});
