import { describe, expect, it } from "vitest";
import { putPermissionsBodySchema } from "@onecli/api/lib/openapi/services";
import type { ServicePermissions } from "@/lib/api/v2-services";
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
import { permissionsAt } from "./service-fixtures";

const APP = permissionsAt("ask", {
  tools: [
    { tool: "list_charges", class: "read", level: "allow" },
    { tool: "create_refund", class: "write", level: "ask" },
    { tool: "get_customer", class: "read", level: "allow" },
    { tool: "delete_customer", class: "write", level: "never" },
  ],
});

const KEY: ServicePermissions = permissionsAt("allow");

/** An app whose two levels differ. */
const SPLIT: ServicePermissions = {
  ...APP,
  service: "ask",
  otherReads: "ask",
  otherWrites: "allow",
  otherSplit: true,
};

/** An app that takes one level, holding two from before vaults. */
const ONE_LEVEL: ServicePermissions = {
  ...APP,
  service: "ask",
  otherReads: "allow",
  otherWrites: "ask",
  otherSplit: false,
};

const UNSET = permissionsAt(null, {
  tools: [
    { tool: "list_charges", class: "read", level: null },
    { tool: "create_refund", class: "write", level: null },
  ],
});

describe("a service's permissions as a draft", () => {
  it("reads one level per tool and the service's own", () => {
    expect(draftOf(APP)).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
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
    expect(draft.service).toBe("ask");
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

  // The API reads a tool with no row as the service's level. So once the service
  // gets a level, a tool that had nothing set shows that level too.
  it("a tool with nothing set follows the service's new level", () => {
    const draft = withEdits(UNSET, { service: "ask", tools: {} });
    expect(draft).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      tools: { list_charges: "ask", create_refund: "ask" },
    });
  });

  it("a tool that was set keeps its level when the service's changes", () => {
    const draft = withEdits(APP, { service: "never", tools: {} });
    expect(draft.service).toBe("never");
    expect(draft.tools.list_charges).toBe("allow");
  });
});

describe("the body of a permissions save", () => {
  it("sends the service's level and only the tools that differ from it", () => {
    expect(writeOf(draftOf(APP))).toEqual({
      service: "ask",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "delete_customer", level: "never" },
      ],
    });
  });

  it("sends a key's one level and no tools", () => {
    expect(writeOf(withEdits(KEY, { service: "ask", tools: {} }))).toEqual({
      service: "ask",
      tools: [],
    });
  });

  it("leaves out a tool with nothing set, and can send a null service", () => {
    const draft = withEdits(UNSET, { tools: { create_refund: "ask" } });
    expect(writeOf(draft)).toEqual({
      service: null,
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

describe("the service's switch", () => {
  it("is on unless the service and every tool are Never", () => {
    expect(isOn(draftOf(APP))).toBe(true);
    expect(isOn(draftOf(KEY))).toBe(true);
    expect(isOn(draftOf(UNSET))).toBe(true);
    const never = {
      service: "never",
      otherReads: "never",
      otherWrites: "never",
    } as const;
    expect(isOn({ ...never, tools: {} })).toBe(false);
    expect(isOn({ ...never, tools: { a: "never", b: "never" } })).toBe(false);
    // One tool still allowed: agents can still use the service.
    expect(isOn({ ...never, tools: { a: "never", b: "allow" } })).toBe(true);
    // Every tool refused, other requests still asked about: not off.
    expect(
      isOn({
        service: "ask",
        otherReads: "ask",
        otherWrites: "ask",
        tools: { a: "never" },
      }),
    ).toBe(true);
    // Other writes refused, other reads still allowed: not off, though the
    // service's own level (the stricter) reads Never.
    expect(isOn({ ...never, otherReads: "allow", tools: { a: "never" } })).toBe(
      true,
    );
  });

  it("off refuses the service and every tool, and saves as the service alone", () => {
    const draft = withEdits(APP, switchedOff(APP));
    expect(isOn(draft)).toBe(false);
    expect(writeOf(draft)).toEqual({ service: "never", tools: [] });
  });

  it("on again gives an app the defaults: reads allowed, writes and the rest ask", () => {
    const off = permissionsAt("never", {
      tools: APP.tools.map((tool) => ({ ...tool, level: "never" })),
    });
    const draft = withEdits(off, switchedOn("app", off));
    expect(isOn(draft)).toBe(true);
    expect(draft).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      tools: {
        list_charges: "allow",
        create_refund: "ask",
        get_customer: "allow",
        delete_customer: "ask",
      },
    });
    expect(writeOf(draft)).toEqual({
      service: "ask",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
      ],
    });
  });

  it("on again gives a key Always allow", () => {
    const off: ServicePermissions = permissionsAt("never");
    expect(withEdits(off, switchedOn("api_key", off)).service).toBe("allow");
    expect(withEdits(off, switchedOn("llm_key", off)).service).toBe("allow");
  });
});

describe("other reads and other writes", () => {
  it("reads the two levels, and the service's as the stricter", () => {
    const draft = draftOf(SPLIT);
    expect([draft.service, draft.otherReads, draft.otherWrites]).toEqual([
      "ask",
      "ask",
      "allow",
    ]);
  });

  it("sends a level only when it differs from the service's", () => {
    expect(writeOf(draftOf(SPLIT))).toEqual({
      service: "ask",
      otherWrites: "allow",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "delete_customer", level: "never" },
      ],
    });
  });

  it("an edit of one level leaves the other and every tool", () => {
    const draft = withEdits(SPLIT, { otherWrites: "never", tools: {} });
    expect([draft.service, draft.otherReads, draft.otherWrites]).toEqual([
      "never",
      "ask",
      "never",
    ]);
    expect(draft.tools).toEqual(draftOf(SPLIT).tools);
    expect(sameDraft(draft, draftOf(SPLIT))).toBe(false);
    expect(writeOf(draft)).toEqual({
      service: "never",
      otherReads: "ask",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "create_refund", level: "ask" },
        { tool: "get_customer", level: "allow" },
      ],
    });
  });

  it("the two set alike save as the body from before they were two", () => {
    const draft = withEdits(SPLIT, { otherWrites: "ask", tools: {} });
    expect(writeOf(draft)).toEqual(writeOf(draftOf(APP)));
  });

  it("one with nothing set follows the other once that is picked", () => {
    const unset: ServicePermissions = {
      ...UNSET,
      otherReads: null,
      otherWrites: null,
      otherSplit: true,
    };
    const draft = withEdits(unset, { otherReads: "ask", tools: {} });
    expect(draft).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      tools: { list_charges: "ask", create_refund: "ask" },
    });
    expect(writeOf(draft)).toEqual({ service: "ask", tools: [] });
  });

  it("the switch sets both: off to Never, on again to the defaults", () => {
    const off = withEdits(SPLIT, switchedOff(SPLIT));
    expect(isOn(off)).toBe(false);
    expect(writeOf(off)).toEqual({ service: "never", tools: [] });
    const on = withEdits(SPLIT, switchedOn("app", SPLIT));
    expect([on.otherReads, on.otherWrites]).toEqual(["ask", "ask"]);
  });

  it("an app that takes one level shows and saves one: the stricter", () => {
    const draft = draftOf(ONE_LEVEL);
    expect([draft.service, draft.otherReads, draft.otherWrites]).toEqual([
      "ask",
      "ask",
      "ask",
    ]);
    // An edit of a level it does not have is dropped.
    const edited = withEdits(ONE_LEVEL, { otherReads: "never", tools: {} });
    expect(sameDraft(edited, draft)).toBe(true);
    expect(writeOf(edited)).toEqual(writeOf(draftOf(APP)));
  });

  it("is a body the API's schema takes", () => {
    for (const draft of [
      draftOf(SPLIT),
      withEdits(SPLIT, { otherWrites: "never", tools: {} }),
      withEdits(SPLIT, switchedOff(SPLIT)),
    ]) {
      const parsed = putPermissionsBodySchema.safeParse(writeOf(draft));
      expect(parsed.success, JSON.stringify(writeOf(draft))).toBe(true);
    }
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
      groupsOf(
        permissionsAt("ask", {
          tools: [{ tool: "create_refund", class: "write", level: "ask" }],
        }),
      ).map((g) => g.id),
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
