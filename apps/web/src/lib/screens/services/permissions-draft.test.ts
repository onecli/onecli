import { describe, expect, it } from "vitest";
import { putPermissionsBodySchema } from "@onecli/api/lib/openapi/services";
import type { ServicePermissions } from "@/lib/api/v2-services";
import {
  NO_EDITS,
  asksAnywhere,
  draftOf,
  groupsOf,
  isOn,
  matching,
  notGrantedOf,
  nothingUsable,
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
      withEdits(APP, switchedOn("app", APP, true)),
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
    const draft = withEdits(off, switchedOn("app", off, true));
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

  it("on again where no approval can be added allows everything", () => {
    const off = permissionsAt("never", {
      tools: APP.tools.map((tool) => ({ ...tool, level: "never" })),
    });
    const draft = withEdits(off, switchedOn("app", off, false));
    expect(asksAnywhere(draft)).toBe(false);
    expect(writeOf(draft)).toEqual({ service: "allow", tools: [] });
  });

  it("off and on again there, before a save, keeps the approvals it has", () => {
    // They could not be set again: the plan only keeps them.
    expect(asksAnywhere(draftOf(APP))).toBe(true);
    expect(withEdits(APP, switchedOn("app", APP, false))).toEqual(draftOf(APP));
  });

  it("on again gives a key Always allow", () => {
    const off: ServicePermissions = permissionsAt("never");
    expect(withEdits(off, switchedOn("api_key", off, true)).service).toBe(
      "allow",
    );
    expect(withEdits(off, switchedOn("llm_key", off, true)).service).toBe(
      "allow",
    );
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
    const on = withEdits(SPLIT, switchedOn("app", SPLIT, true));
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

  /** Signed in with only "Send emails" ticked. */
  const PARTIAL = permissionsAt("allow", {
    tools: [
      {
        tool: "get_message",
        class: "read",
        level: "allow",
        granted: false,
        fallsTo: "otherReads",
      },
      {
        tool: "send_email",
        class: "write",
        level: "allow",
        granted: true,
        fallsTo: "otherWrites",
      },
      {
        tool: "trash_message",
        class: "write",
        level: "ask",
        granted: false,
        fallsTo: "otherWrites",
      },
    ],
    notGranted: [
      { scope: "gmail.readonly", name: "Read emails", description: "" },
      { scope: "gmail.modify", name: "Manage emails", description: "" },
    ],
  });

  it("list only the tools the connection was given", () => {
    expect(groupsOf(PARTIAL)).toEqual([
      { id: "write", title: "Write / delete", tools: ["send_email"] },
    ]);
  });

  it("a tool that is not listed keeps its level through a save", () => {
    expect(draftOf(PARTIAL).tools).toEqual({
      get_message: "allow",
      send_email: "allow",
      trash_message: "ask",
    });
    expect(writeOf(draftOf(PARTIAL)).tools).toContainEqual({
      tool: "trash_message",
      level: "ask",
    });
  });

  // "Other requests" says it is for a request that is none of the tools
  // above, and a tool that is not listed is not above.
  it("a stricter level picked for what is not listed holds for a tool that is not listed", () => {
    const split = { ...PARTIAL, otherSplit: true };
    expect(withEdits(split, { otherReads: "ask", tools: {} }).tools).toEqual({
      get_message: "ask",
      send_email: "allow",
      trash_message: "ask",
    });
    expect(withEdits(split, { otherWrites: "never", tools: {} }).tools).toEqual(
      { get_message: "allow", send_email: "allow", trash_message: "never" },
    );
    // Everything on the screen set to Never: nothing is left allowed.
    const all = withEdits(PARTIAL, {
      service: "never",
      tools: { send_email: "never" },
    });
    expect(isOn(all)).toBe(false);
    expect(writeOf(all).tools).toEqual([]);
  });

  // Onyx's search reads, and is a POST. "Other reads" is a GET or a HEAD, so
  // it is not what decides it.
  it("goes by how the tool is sent, not by what it does", () => {
    const onyx = permissionsAt("allow", {
      otherSplit: true,
      tools: [
        {
          tool: "search",
          class: "read",
          level: "allow",
          granted: false,
          fallsTo: "otherWrites",
        },
        {
          tool: "query",
          class: "read",
          level: "allow",
          granted: false,
          fallsTo: "service",
        },
      ],
    });
    // One that can be sent either way takes the stricter pick.
    expect(withEdits(onyx, { otherReads: "never", tools: {} }).tools).toEqual({
      search: "allow",
      query: "never",
    });
    expect(
      withEdits(onyx, { otherReads: "never", otherWrites: "ask", tools: {} })
        .tools,
    ).toEqual({ search: "ask", query: "never" });
  });

  it("a looser level picked for what is not listed opens no tool that is not listed", () => {
    const strict = {
      ...PARTIAL,
      service: "never" as const,
      otherReads: "never" as const,
      otherWrites: "never" as const,
    };
    expect(withEdits(strict, { service: "allow", tools: {} }).tools).toEqual({
      get_message: "allow",
      send_email: "allow",
      trash_message: "ask",
    });
    // Picked and put back before the save: as it was.
    expect(withEdits(PARTIAL, { service: "allow", tools: {} })).toEqual(
      draftOf(PARTIAL),
    );
    // The same for a level stricter than a tool nobody sees: putting it
    // back must not add an approval to that tool.
    const asking = {
      ...PARTIAL,
      service: "ask" as const,
      otherReads: "ask" as const,
      otherWrites: "ask" as const,
    };
    for (const back of [
      { service: "ask" as const, tools: {} },
      { otherReads: "ask" as const, tools: {} },
      { otherWrites: "ask" as const, tools: {} },
    ]) {
      expect(withEdits(asking, back)).toEqual(draftOf(asking));
    }
  });

  it("the main switch sets the tools that are not listed too", () => {
    expect(isOn(withEdits(PARTIAL, switchedOff(PARTIAL)))).toBe(false);
    expect(
      withEdits(PARTIAL, switchedOn("app", PARTIAL, true)).tools.get_message,
    ).toBe("allow");
  });

  it("say what was not given, in the app's own names", () => {
    expect(notGrantedOf(PARTIAL)?.names).toEqual([
      "Read emails",
      "Manage emails",
    ]);
  });

  it("say what each missing permission would add, by the tools' names", () => {
    const told = notGrantedOf({
      ...PARTIAL,
      tools: PARTIAL.tools.map((tool) => ({
        ...tool,
        name: tool.tool === "get_message" ? "Read message" : undefined,
      })),
      notGranted: [
        {
          scope: "gmail.readonly",
          name: "Read emails",
          description: "",
          tools: ["get_message"],
        },
        {
          scope: "gmail.modify",
          name: "Manage emails",
          description: "",
          tools: ["get_message", "trash_message"],
        },
      ],
    });
    expect(told?.adds).toEqual([
      { name: "Read emails", tools: ["Read message"] },
      // A tool with no name is shown by its id.
      { name: "Manage emails", tools: ["Read message", "trash_message"] },
    ]);
  });

  it("say what they add together when the API does not say which tool waits on which", () => {
    // PARTIAL names no tool under its permissions.
    expect(notGrantedOf(PARTIAL)?.adds).toEqual([
      {
        name: "Read emails, Manage emails",
        tools: ["get_message", "trash_message"],
      },
    ]);
  });

  it("say when the connection can use nothing", () => {
    expect(nothingUsable(PARTIAL)).toBe(false);
    expect(
      nothingUsable({
        ...PARTIAL,
        tools: PARTIAL.tools.map((tool) => ({ ...tool, granted: false })),
      }),
    ).toBe(true);
    // Set up at its provider: it may hold a permission no tool here is for.
    expect(
      nothingUsable({
        ...PARTIAL,
        tools: PARTIAL.tools.map((tool) => ({ ...tool, granted: false })),
        grantSetAtApp: true,
      }),
    ).toBe(false);
    // A key has no tools, and an older API says nothing of them.
    expect(nothingUsable(KEY)).toBe(false);
    expect(nothingUsable(APP)).toBe(false);
  });

  it("say nothing when everything was given, for a key, and for an older API", () => {
    expect(notGrantedOf(APP)).toBeNull();
    expect(notGrantedOf(KEY)).toBeNull();
    expect(notGrantedOf({ ...APP, notGranted: [] })).toBeNull();
  });

  it("say a missing permission that hides no tool too", () => {
    expect(
      notGrantedOf({
        ...APP,
        notGranted: [
          { scope: "drive.readonly", name: "View files", description: "" },
        ],
      }),
    ).toEqual({ names: ["View files"], adds: [] });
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
