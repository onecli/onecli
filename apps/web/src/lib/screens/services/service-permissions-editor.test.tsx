// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServicePermissions } from "@/lib/api/v2-services";
import { ServicePermissionsEditor } from "./service-permissions-editor";
import { aSummary, permissionsAt } from "./service-fixtures";

const gate = vi.hoisted(() => ({
  locked: [] as string[],
  guarded: [] as string[],
  // Made-up words: this also runs in the open-source build.
  words: {
    locked: "locked-word",
    approvalLocked: "approval-locked-word",
    approvalKept: "approval-kept-word",
    seeOptions: "options-word",
  },
}));
vi.mock("@/lib/feature-gate", () => ({
  useFeatureGate: () => ({
    isLocked: (feature: string) => gate.locked.includes(feature),
    guard: (feature: string) => {
      gate.guarded.push(feature);
      return gate.locked.includes(feature);
    },
    words: gate.words,
  }),
}));

afterEach(() => {
  cleanup();
  gate.locked = [];
  gate.guarded = [];
});

const SERVICE = {
  kind: "app",
  name: "sam@acme.com",
  permissionSummary: aSummary(),
} as const;

/** Signed in to Gmail with only "Send emails" ticked. */
const PARTIAL = permissionsAt("allow", {
  otherSplit: true,
  tools: [
    {
      tool: "get_message",
      name: "Read message",
      class: "read",
      level: "allow",
      granted: false,
    },
    {
      tool: "send_email",
      name: "Send email",
      class: "write",
      level: "allow",
      granted: true,
    },
    {
      tool: "trash_message",
      name: "Trash message",
      class: "write",
      level: "allow",
      granted: false,
    },
  ],
  notGranted: [
    { scope: "gmail.readonly", name: "Read emails", description: "" },
    { scope: "gmail.modify", name: "Manage emails", description: "" },
  ],
});

const MISSING = "Missing permissions: Read emails, Manage emails";

const FULL = permissionsAt("allow", {
  otherSplit: true,
  tools: PARTIAL.tools.map((tool) => ({ ...tool, granted: true })),
  notGranted: [],
});

const show = (
  data: ServicePermissions,
  addPermissions = true,
  permissionsSetAt: string | null = null,
  appName: string | null = null,
) => {
  const save = {
    mutateAsync: vi.fn().mockResolvedValue(undefined),
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
  };
  render(
    <ServicePermissionsEditor
      service={SERVICE}
      vaultName="Engineering"
      permissions={{
        data,
        error: null,
        isPending: false,
        isFetching: false,
        refetch: vi.fn(),
      }}
      save={save}
      input={(write) => write}
      layout="sheet"
      addPermissions={
        addPermissions ? <button type="button">Add permissions</button> : null
      }
      permissionsSetAt={permissionsSetAt}
      appName={appName}
      refresh={
        permissionsSetAt ? (
          <button type="button">Refresh permissions</button>
        ) : undefined
      }
      lead={<p>When it applies</p>}
    />,
  );
  return save;
};

/** Signed in to Calendar with every box unticked. */
const NOTHING = permissionsAt("allow", {
  otherSplit: true,
  tools: PARTIAL.tools.map((tool) => ({ ...tool, granted: false })),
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
      tools: ["get_message", "send_email", "trash_message"],
    },
  ],
});

describe("the permissions of an app that was not given everything", () => {
  it("lists only the tools the connection was given", () => {
    show(PARTIAL);
    expect(screen.getByText("Send email")).toBeTruthy();
    expect(screen.queryByText("Read message")).toBeNull();
    expect(screen.queryByText("Trash message")).toBeNull();
    // No tool that reads was given, so there is no group of them.
    expect(screen.queryByText("Read-only")).toBeNull();
  });

  it("names the missing permissions and what that means, with the button that adds them", () => {
    show(PARTIAL);
    expect(screen.getByText(MISSING)).toBeTruthy();
    expect(
      screen.getByText("Agents can't use them until you add them."),
    ).toBeTruthy();
    // No count of tools: the person thinks in permissions.
    expect(screen.queryByText(/tools? (is|are) hidden|not shown/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Add permissions" }),
    ).toBeTruthy();
  });

  it("puts the note first, over every tool and request it lists", () => {
    show(PARTIAL);
    const line = screen.getByText(MISSING);
    for (const below of [
      screen.getByText("Send email"),
      screen.getByText("Not listed above"),
      screen.getAllByRole("listitem")[0]!,
    ]) {
      expect(
        line.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("the note takes the place of the panel's own line, which is back when nothing is missing", () => {
    const lead = <p>Applies to every agent session.</p>;
    const editor = (data: ServicePermissions) => (
      <ServicePermissionsEditor
        service={SERVICE}
        vaultName="Engineering"
        permissions={{
          data,
          error: null,
          isPending: false,
          isFetching: false,
          refetch: vi.fn(),
        }}
        save={{
          mutateAsync: vi.fn().mockResolvedValue(undefined),
          isPending: false,
          isError: false,
          error: null,
          reset: vi.fn(),
        }}
        input={(write) => write}
        layout="sheet"
        lead={lead}
      />
    );
    const { rerender } = render(editor(PARTIAL));
    expect(screen.getByText(MISSING)).toBeTruthy();
    expect(screen.queryByText("Applies to every agent session.")).toBeNull();
    rerender(editor(FULL));
    expect(screen.queryByText(/Missing permission/)).toBeNull();
    expect(screen.getByText("Applies to every agent session.")).toBeTruthy();
  });

  // The list's row already says something is missing, so nothing under the
  // note moves when the permissions land.
  it("keeps the place of each note while the permissions load", () => {
    const loading = (missingPermissions: boolean) => (
      <ServicePermissionsEditor
        service={{
          ...SERVICE,
          permissionSummary: aSummary({ missingPermissions }),
        }}
        vaultName="Engineering"
        permissions={{
          data: undefined,
          error: null,
          isPending: true,
          isFetching: true,
          refetch: vi.fn(),
        }}
        save={{
          mutateAsync: vi.fn(),
          isPending: false,
          isError: false,
          error: null,
          reset: vi.fn(),
        }}
        input={(write) => write}
        layout="sheet"
        lead={<p>When it applies</p>}
        limit={<p>What it reaches</p>}
        refresh={<button type="button">Refresh permissions</button>}
      />
    );
    const { rerender } = render(loading(true));
    // What limits the app reads on its own, beside the permissions.
    expect(screen.getByText("What it reaches")).toBeInTheDocument();
    expect(screen.getByTestId("loading-note")).toBeInTheDocument();
    expect(screen.queryByTestId("loading-lock-note")).toBeNull();
    expect(screen.queryByText("When it applies")).toBeNull();
    // Nothing missing: the panel's own line and its button are there from
    // the start.
    rerender(loading(false));
    expect(screen.queryByTestId("loading-note")).toBeNull();
    expect(screen.getByText("When it applies")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Refresh permissions" }),
    ).toBeInTheDocument();
    // A plan that cannot add an approval has a line of its own.
    gate.locked = ["policy.manual_approval"];
    rerender(loading(false));
    expect(screen.getByTestId("loading-lock-note")).toBeInTheDocument();
  });

  it("shows every tool and no note once everything is allowed", () => {
    show(FULL);
    expect(screen.getByText("Read message")).toBeTruthy();
    expect(screen.getByText("Send email")).toBeTruthy();
    expect(screen.getByText("Trash message")).toBeTruthy();
    expect(screen.queryByText(/Missing permission/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Add permissions" }),
    ).toBeNull();
  });

  it("a screen with no sign-in to offer says the note without the button", () => {
    show(PARTIAL, false);
    expect(screen.getByText(MISSING)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Add permissions" }),
    ).toBeNull();
  });

  it("shows nothing as allowed when the connection was given no permission", () => {
    show(NOTHING);
    // No tool, and no row for other requests with a level on it.
    expect(screen.queryByText("Requests")).toBeNull();
    expect(screen.queryByText("Not listed above")).toBeNull();
    expect(screen.queryAllByRole("listitem")).toEqual([]);
    expect(screen.queryByText("No tool matches.")).toBeNull();
    // Only what is missing, and the way to add it.
    expect(screen.getByText(MISSING)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Add permissions" }),
    ).toBeTruthy();
  });

  it("opens the note to show what each missing permission would add", async () => {
    show(NOTHING);
    const note = screen.getByRole("button", { name: new RegExp(MISSING) });
    expect(note).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Read emails:")).toBeNull();

    await userEvent.click(note);
    expect(note).toHaveAttribute("aria-expanded", "true");
    const read = screen.getByText("Read emails:").parentElement!;
    expect(read.textContent).toContain("Read message");
    expect(read.textContent).not.toContain("Trash message");
    const manage = screen.getByText("Manage emails:").parentElement!;
    for (const tool of ["Read message", "Send email", "Trash message"])
      expect(manage.textContent).toContain(tool);
    // Opening it sets nothing: there is still nothing to save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await userEvent.click(note);
    expect(screen.queryByText("Read emails:")).toBeNull();
  });

  it("lists the hidden tools together when the API does not say which permission each waits on", async () => {
    show(PARTIAL);
    await userEvent.click(
      screen.getByRole("button", { name: new RegExp(MISSING) }),
    );
    const all = screen.getByText("Read emails, Manage emails:").parentElement!;
    expect(all.textContent).toContain("Read message");
    expect(all.textContent).toContain("Trash message");
    expect(all.textContent).not.toContain("Send email");
  });

  it("a note with nothing to show does not open", () => {
    show(
      permissionsAt("allow", {
        otherSplit: true,
        tools: FULL.tools,
        notGranted: [
          { scope: "drive.readonly", name: "View files", description: "" },
        ],
      }),
    );
    expect(screen.getByText("Missing permission: View files")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /Missing permission/ }),
    ).toBeNull();
  });

  // A key that holds everything can lose some at its app, and one made
  // before its app could be asked was never read.
  it("offers the refresh beside the panel's line when a key lacks nothing", () => {
    show(FULL, true, "AWS");
    expect(
      screen.getByRole("button", { name: "Refresh permissions" }),
    ).toBeTruthy();
    expect(screen.getByText("When it applies")).toBeTruthy();
    expect(screen.queryByText(/Missing permission/)).toBeNull();
  });

  it("leaves the refresh to the note when something is missing", () => {
    show(PARTIAL, true, "AWS");
    // The note's own button is the screen's `addPermissions`.
    expect(
      screen.queryByRole("button", { name: "Refresh permissions" }),
    ).toBeNull();
    expect(screen.queryByText("When it applies")).toBeNull();
  });

  it("offers no refresh for an app that signs in", () => {
    show(FULL);
    expect(
      screen.queryByRole("button", { name: "Refresh permissions" }),
    ).toBeNull();
    expect(screen.getByText("When it applies")).toBeTruthy();
  });

  it("says where a key's permissions are set, for an app given keys", () => {
    show(PARTIAL, true, "AWS");
    expect(screen.getByText("Add them in AWS, then refresh.")).toBeTruthy();
  });

  // Zoom, monday.com, Attio, a GitHub App: nothing is ticked at sign-in.
  it("says they are added at the app, for a sign-in that asks for nothing", () => {
    show({ ...PARTIAL, grantSetAtApp: true }, true, null, "Zoom");
    expect(
      screen.getByText(
        "Ask an admin to add them to the app at Zoom, then reconnect.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/until you add/)).toBeNull();
  });

  // A service's own name can be an account's ("sam@acme.com").
  it("does not say where, when the app's name is not known", () => {
    show({ ...PARTIAL, grantSetAtApp: true });
    expect(
      screen.getByText("Agents can't use them until you add them."),
    ).toBeTruthy();
  });

  it("lists two missing permissions that share a name, each with its tools", async () => {
    show(
      permissionsAt("allow", {
        otherSplit: true,
        tools: PARTIAL.tools.map((tool) => ({ ...tool, granted: false })),
        notGranted: [
          {
            scope: "a",
            name: "Boards",
            description: "",
            tools: ["get_message"],
          },
          {
            scope: "b",
            name: "Boards",
            description: "",
            tools: ["send_email"],
          },
        ],
      }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: /Missing permissions/ }),
    );
    expect(screen.getAllByText("Boards:")).toHaveLength(2);
    expect(screen.getByText("Read message")).toBeTruthy();
    expect(screen.getByText("Send email")).toBeTruthy();
  });

  it("names three missing permissions at most, and lists every one when opened", async () => {
    const names = ["EC2", "CloudWatch Logs", "DynamoDB", "SES", "IAM"];
    show(
      permissionsAt("allow", {
        otherSplit: true,
        tools: FULL.tools,
        notGranted: names.map((name) => ({
          scope: name,
          name,
          description: "",
          tools: [],
        })),
      }),
    );
    const note = screen.getByRole("button", {
      name: /Missing permissions: EC2, CloudWatch Logs, DynamoDB…/,
    });
    expect(screen.queryByText("SES")).toBeNull();
    await userEvent.click(note);
    for (const name of names) expect(screen.getByText(name)).toBeTruthy();
  });

  // A sign-in that allows less can leave too few tools for a search to be
  // offered. What was typed still filters them, so the field stays.
  it("keeps the search field while something is typed, however few tools are left", async () => {
    const many = (granted: (i: number) => boolean) =>
      permissionsAt("allow", {
        otherSplit: true,
        tools: Array.from({ length: 9 }, (_, i) => ({
          tool: `tool_${i}`,
          name: `Tool ${i}`,
          class: "read" as const,
          level: "allow" as const,
          granted: granted(i),
        })),
        notGranted: granted(8)
          ? []
          : [{ scope: "gmail.modify", name: "Manage emails", description: "" }],
      });
    const editor = (data: ServicePermissions) => (
      <ServicePermissionsEditor
        service={SERVICE}
        vaultName="Engineering"
        permissions={{
          data,
          error: null,
          isPending: false,
          isFetching: false,
          refetch: vi.fn(),
        }}
        save={{
          mutateAsync: vi.fn().mockResolvedValue(undefined),
          isPending: false,
          isError: false,
          error: null,
          reset: vi.fn(),
        }}
        input={(write) => write}
        layout="sheet"
        addPermissions={<button type="button">Add permissions</button>}
      />
    );
    const { rerender } = render(editor(many(() => true)));
    const search = screen.getByRole("searchbox", { name: "Find a tool" });
    await userEvent.type(search, "Tool 0");
    expect(screen.queryByText("Tool 1")).toBeNull();

    // Signed in again with less: one tool is left.
    rerender(editor(many((i) => i === 0)));
    const kept = screen.getByRole("searchbox", { name: "Find a tool" });
    expect(kept).toHaveValue("Tool 0");
    // Cleared, the note and its button are back, and no field is offered
    // for one tool.
    await userEvent.clear(kept);
    expect(screen.getByText("Missing permission: Manage emails")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Add permissions" }),
    ).toBeTruthy();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("a save keeps the level of a tool that is not listed", async () => {
    const save = show(PARTIAL);
    // Change the one tool that is listed, then save.
    await userEvent.click(
      screen.getAllByRole("radio", { name: /Never/ })[0] as HTMLElement,
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const sent = save.mutateAsync.mock.calls[0]?.[0] as {
      service: string;
      tools: { tool: string; level: string }[];
    };
    expect(sent.tools).toContainEqual({ tool: "send_email", level: "never" });
    // Nothing turned the hidden tools off: they are still at the service's
    // level, which a save leaves out.
    expect(sent.service).toBe("allow");
    expect(sent.tools.some((t) => t.tool === "trash_message")).toBe(false);
  });
});

describe("on a plan that cannot add an approval", () => {
  const APPROVALS = "policy.manual_approval";
  const LOCKED = "Needs approval, locked-word";
  /** One tool saved as an approval, one not. */
  const ONE_ASKS = permissionsAt("allow", {
    otherSplit: true,
    tools: PARTIAL.tools.map((tool) => ({
      ...tool,
      granted: true,
      level: tool.tool === "send_email" ? "ask" : "allow",
    })),
    notGranted: [],
  });
  const levelOf = (tool: string, name: string) =>
    within(screen.getByRole("group", { name: tool })).getByRole("radio", {
      name,
    });

  it("locks Needs approval on what has none saved: picking it opens the upgrade", async () => {
    gate.locked = [APPROVALS];
    show(FULL);
    expect(screen.getByText("approval-locked-word")).toBeTruthy();
    for (const row of ["Send email", "Other reads", "Other writes"]) {
      await userEvent.click(levelOf(row, LOCKED));
      expect(levelOf(row, "Always allow")).toBeChecked();
    }
    expect(gate.guarded).toEqual([APPROVALS, APPROVALS, APPROVALS]);
    // Nothing was picked, so there is nothing to save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps an approval that is saved: it can be left and picked back", async () => {
    gate.locked = [APPROVALS];
    show(ONE_ASKS);
    expect(screen.getByText("approval-kept-word")).toBeTruthy();
    await userEvent.click(levelOf("Send email", "Never"));
    await userEvent.click(levelOf("Send email", "Needs approval"));
    expect(levelOf("Send email", "Needs approval")).toBeChecked();
    expect(gate.guarded).toEqual([]);
    // Its neighbour has none, so there it is locked.
    expect(levelOf("Trash message", LOCKED)).not.toBeChecked();
  });

  it("saves another tool's change with the kept approval in it", async () => {
    gate.locked = [APPROVALS];
    const save = show(ONE_ASKS);
    await userEvent.click(levelOf("Trash message", "Never"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save.mutateAsync).toHaveBeenCalledWith({
      service: "allow",
      tools: [
        { tool: "send_email", level: "ask" },
        { tool: "trash_message", level: "never" },
      ],
    });
  });

  it("locks Set all to Needs approval while one of the tools has none", async () => {
    gate.locked = [APPROVALS];
    show(ONE_ASKS);
    await userEvent.click(
      screen.getByRole("button", { name: /^Write \/ delete/ }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", {
        name: /^Set all to Needs approval\s*, locked-word$/,
      }),
    );
    expect(gate.guarded).toEqual([APPROVALS]);
    expect(levelOf("Trash message", "Always allow")).toBeChecked();
  });

  it("says nothing and locks nothing on a plan that has approvals", async () => {
    show(FULL);
    expect(screen.queryByText("approval-locked-word")).toBeNull();
    await userEvent.click(levelOf("Send email", "Needs approval"));
    expect(levelOf("Send email", "Needs approval")).toBeChecked();
  });

  it("shows no note where the connection can use nothing", () => {
    gate.locked = [APPROVALS];
    show(NOTHING);
    expect(screen.queryByText("approval-locked-word")).toBeNull();
  });
});
