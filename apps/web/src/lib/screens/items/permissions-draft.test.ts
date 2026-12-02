import { describe, expect, it } from "vitest";
import { putPermissionsBodySchema } from "@onecli/api/lib/openapi/items";
import type { ItemPermissions } from "@/lib/api/v2-items";
import {
  NO_EDITS,
  draftOf,
  groupsOf,
  isOn,
  matching,
  sameDraft,
  sharedLevel,
  switchedOff,
  switchedOn,
  withEdits,
  writeOf,
} from "./permissions-draft";

const APP: ItemPermissions = {
  item: "ask",
  tools: [
    { tool: "list_charges", class: "read", level: "allow" },
    { tool: "create_refund", class: "write", level: "ask" },
    { tool: "get_customer", class: "read", level: "allow" },
    { tool: "delete_customer", class: "write", level: "never" },
  ],
};

const KEY: ItemPermissions = { item: "allow", tools: [] };

const UNSET: ItemPermissions = {
  item: null,
  tools: [
    { tool: "list_charges", class: "read", level: null },
    { tool: "create_refund", class: "write", level: null },
  ],
};

describe("an item's permissions as a draft", () => {
  it("reads one level per tool and the item's own", () => {
    expect(draftOf(APP)).toEqual({
      item: "ask",
      tools: {
        list_charges: "allow",
        create_refund: "ask",
        get_customer: "allow",
        delete_customer: "never",
      },
    });
  });

  it("with no edits is what was read, and counts as unchanged", () => {
    expect(sameDraft(withEdits(APP, NO_EDITS), draftOf(APP))).toBe(true);
    expect(sameDraft(withEdits(UNSET, NO_EDITS), draftOf(UNSET))).toBe(true);
  });

  it("lays an edit over one tool and leaves the rest", () => {
    const draft = withEdits(APP, { tools: { create_refund: "never" } });
    expect(draft.tools.create_refund).toBe("never");
    expect(draft.tools.list_charges).toBe("allow");
    expect(draft.item).toBe("ask");
    expect(sameDraft(draft, draftOf(APP))).toBe(false);
  });

  it("an edit back to what was read counts as unchanged", () => {
    const draft = withEdits(APP, { tools: { create_refund: "ask" } });
    expect(sameDraft(draft, draftOf(APP))).toBe(true);
  });

  it("drops an edit for a tool the app no longer lists", () => {
    const draft = withEdits(APP, { tools: { gone_tool: "allow" } });
    expect(Object.keys(draft.tools)).not.toContain("gone_tool");
  });

  // The API reads a tool with no row as the item's level. So once the item
  // gets a level, a tool that had nothing set shows that level too.
  it("a tool with nothing set follows the item's new level", () => {
    const draft = withEdits(UNSET, { item: "ask", tools: {} });
    expect(draft).toEqual({
      item: "ask",
      tools: { list_charges: "ask", create_refund: "ask" },
    });
  });

  it("a tool that was set keeps its level when the item's changes", () => {
    const draft = withEdits(APP, { item: "never", tools: {} });
    expect(draft.item).toBe("never");
    expect(draft.tools.list_charges).toBe("allow");
  });
});

describe("the body of a permissions save", () => {
  it("sends the item's level and only the tools that differ from it", () => {
    expect(writeOf(draftOf(APP))).toEqual({
      item: "ask",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "delete_customer", level: "never" },
      ],
    });
  });

  it("sends a key's one level and no tools", () => {
    expect(writeOf(withEdits(KEY, { item: "ask", tools: {} }))).toEqual({
      item: "ask",
      tools: [],
    });
  });

  it("leaves out a tool with nothing set, and can send a null item", () => {
    const draft = withEdits(UNSET, { tools: { create_refund: "ask" } });
    expect(writeOf(draft)).toEqual({
      item: null,
      tools: [{ tool: "create_refund", level: "ask" }],
    });
  });

  it("is always a body the API's schema takes", () => {
    const drafts = [
      draftOf(APP),
      draftOf(KEY),
      draftOf(UNSET),
      withEdits(APP, switchedOff(APP)),
      withEdits(APP, switchedOn("app", APP)),
      withEdits(UNSET, { tools: { create_refund: "ask" } }),
    ];
    for (const draft of drafts) {
      const parsed = putPermissionsBodySchema.safeParse(writeOf(draft));
      expect(parsed.success, JSON.stringify(writeOf(draft))).toBe(true);
    }
  });
});

describe("the item's switch", () => {
  it("is on unless the item and every tool are Never", () => {
    expect(isOn(draftOf(APP))).toBe(true);
    expect(isOn(draftOf(KEY))).toBe(true);
    expect(isOn(draftOf(UNSET))).toBe(true);
    expect(isOn({ item: "never", tools: {} })).toBe(false);
    expect(isOn({ item: "never", tools: { a: "never", b: "never" } })).toBe(
      false,
    );
    // One tool still allowed: agents can still use the item.
    expect(isOn({ item: "never", tools: { a: "never", b: "allow" } })).toBe(
      true,
    );
    // Every tool refused, other requests still asked about: not off.
    expect(isOn({ item: "ask", tools: { a: "never" } })).toBe(true);
  });

  it("off refuses the item and every tool, and saves as the item alone", () => {
    const draft = withEdits(APP, switchedOff(APP));
    expect(isOn(draft)).toBe(false);
    expect(writeOf(draft)).toEqual({ item: "never", tools: [] });
  });

  it("on again gives an app the defaults: reads allowed, writes and the rest ask", () => {
    const off: ItemPermissions = {
      item: "never",
      tools: APP.tools.map((tool) => ({ ...tool, level: "never" })),
    };
    const draft = withEdits(off, switchedOn("app", off));
    expect(isOn(draft)).toBe(true);
    expect(draft).toEqual({
      item: "ask",
      tools: {
        list_charges: "allow",
        create_refund: "ask",
        get_customer: "allow",
        delete_customer: "ask",
      },
    });
    expect(writeOf(draft)).toEqual({
      item: "ask",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
      ],
    });
  });

  it("on again gives a key Always allow", () => {
    const off: ItemPermissions = { item: "never", tools: [] };
    expect(withEdits(off, switchedOn("api_key", off)).item).toBe("allow");
    expect(withEdits(off, switchedOn("llm_key", off)).item).toBe("allow");
  });
});

describe("the groups of an app's tools", () => {
  it("are read-only then write, in the API's order, and skip an empty one", () => {
    expect(groupsOf(APP)).toEqual([
      {
        id: "read",
        title: "Read-only",
        tools: ["list_charges", "get_customer"],
      },
      {
        id: "write",
        title: "Write / delete",
        tools: ["create_refund", "delete_customer"],
      },
    ]);
    expect(groupsOf(KEY)).toEqual([]);
    expect(
      groupsOf({
        item: "ask",
        tools: [{ tool: "create_refund", class: "write", level: "ask" }],
      }).map((g) => g.id),
    ).toEqual(["write"]);
  });

  it("search matches a part of a name, any case, and nothing typed is all", () => {
    const tools = ["list_charges", "create_refund", "get_customer"];
    expect(matching(tools, "")).toEqual(tools);
    expect(matching(tools, "   ")).toEqual(tools);
    expect(matching(tools, "CUST")).toEqual(["get_customer"]);
    expect(matching(tools, " re ")).toEqual(["create_refund"]);
    expect(matching(tools, "zzz")).toEqual([]);
  });

  it("names the level a group shares, mixed when they differ, null when none is set", () => {
    const draft = draftOf(APP);
    expect(sharedLevel(draft, ["list_charges", "get_customer"])).toBe("allow");
    expect(sharedLevel(draft, ["create_refund", "delete_customer"])).toBe(
      "mixed",
    );
    expect(sharedLevel(draftOf(UNSET), ["list_charges"])).toBeNull();
    expect(
      sharedLevel(withEdits(UNSET, { tools: { list_charges: "ask" } }), [
        "list_charges",
        "create_refund",
      ]),
    ).toBe("mixed");
    expect(sharedLevel(draft, [])).toBeNull();
  });
});
