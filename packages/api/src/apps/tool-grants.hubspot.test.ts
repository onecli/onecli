import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { missingPermissions, setAtProvider } from "./missing-permissions";
import {
  missingPermissionTools,
  reportedMissingPermissions,
  ungrantedTools,
  toolScopesOf,
} from "./tool-grants";

const REQUIRED = [
  "oauth",
  "crm.objects.contacts.read",
  "crm.objects.companies.read",
  "crm.objects.deals.read",
  "crm.objects.owners.read",
  "tickets",
];
const CONTACTS = "crm.objects.contacts.write";
const COMPANIES = "crm.objects.companies.write";
const DEALS = "crm.objects.deals.write";

const allTools = () =>
  (getAppPermissionDefinition("hubspot")?.groups ?? []).flatMap((group) =>
    group.tools.map((tool) => tool.id),
  );

const hidden = (scopes: string[]) =>
  [...ungrantedTools("hubspot", scopes)].sort();

describe("HubSpot, whose permissions to change records are optional", () => {
  it("hides nothing when every permission was given", () => {
    expect(hidden([...REQUIRED, CONTACTS, COMPANIES, DEALS])).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(hidden([])).toEqual([]);
  });

  it("hides the tools that change a kind of record the person unticked", () => {
    expect(hidden([...REQUIRED, COMPANIES, DEALS])).toEqual([
      "create_contact",
      "update_contact",
    ]);
    expect(hidden([...REQUIRED, CONTACTS, DEALS])).toEqual([
      "create_company",
      "update_company",
    ]);
    expect(hidden([...REQUIRED, CONTACTS, COMPANIES])).toEqual([
      "create_deal",
      "update_deal",
    ]);
  });

  it("hides all six when none of the three was given, and nothing else", () => {
    expect(hidden(REQUIRED)).toEqual([
      "create_company",
      "create_contact",
      "create_deal",
      "update_company",
      "update_contact",
      "update_deal",
    ]);
  });

  it("keeps tickets, which one permission views and changes", () => {
    const out = ungrantedTools("hubspot", REQUIRED);
    for (const tool of [
      "list_tickets",
      "get_ticket",
      "create_ticket",
      "update_ticket",
    ])
      expect(out.has(tool), tool).toBe(false);
  });

  it("keeps tickets when HubSpot names the permission the new way", () => {
    const renamed = REQUIRED.filter((scope) => scope !== "tickets").concat(
      "crm.objects.tickets.read",
      "crm.objects.tickets.write",
    );
    const out = ungrantedTools("hubspot", renamed);
    for (const tool of [
      "list_tickets",
      "get_ticket",
      "create_ticket",
      "update_ticket",
    ])
      expect(out.has(tool), tool).toBe(false);
  });

  it("keeps a search and the associations, which are over any kind of record", () => {
    const out = ungrantedTools("hubspot", REQUIRED);
    for (const tool of [
      "search_crm",
      "list_associations",
      "create_association",
      "delete_association",
    ])
      expect(out.has(tool), tool).toBe(false);
  });

  it("counts the three optional permissions as asked, and no other", () => {
    expect(missingPermissions("hubspot", REQUIRED).map((p) => p.scope)).toEqual(
      [CONTACTS, COMPANIES, DEALS],
    );
  });

  it("names what is missing apart from the permission that only views", () => {
    // The sign-in offers them, so every one not given is reported.
    expect(setAtProvider("hubspot")).toBe(false);
    expect(
      reportedMissingPermissions("hubspot", REQUIRED).map((p) => p.name),
    ).toEqual(["Write contacts", "Write companies", "Write deals"]);
  });

  it("keeps a search and the associations for a grant that views only line items or quotes", () => {
    for (const scope of [
      "crm.objects.line_items.read",
      "crm.objects.quotes.read",
    ]) {
      const out = ungrantedTools("hubspot", ["oauth", scope]);
      expect(out.has("search_crm"), scope).toBe(false);
      expect(out.has("list_associations"), scope).toBe(false);
    }
  });

  it("says which tools each missing permission would add", () => {
    const missing = missingPermissionTools("hubspot", [...REQUIRED, DEALS]);
    expect(missing.map((p) => [p.scope, p.tools])).toEqual([
      [CONTACTS, ["create_contact", "update_contact"]],
      [COMPANIES, ["create_company", "update_company"]],
    ]);
  });

  it("gives every tool of the app a line, and names no other", () => {
    expect(Object.keys(toolScopesOf("hubspot")?.tools ?? {}).sort()).toEqual(
      allTools().sort(),
    );
  });
});
