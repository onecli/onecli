// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { OrgRule } from "@/lib/api/v2-org-rules";

const rulesApi = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/api/v2-org-rules", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-org-rules")>()),
  ...rulesApi,
}));
const usageApi = vi.hoisted(() => ({
  vaultNames: vi.fn(async () => [
    { id: "v1", name: "Prod" },
    { id: "v2", name: "Staging" },
  ]),
}));
vi.mock("@/lib/api/v2-usage", async (real) => ({
  ...(await real<typeof import("@/lib/api/v2-usage")>()),
  ...usageApi,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The feature gate, as the organization layout's would answer it.
const gate = vi.hoisted(() => ({
  locked: [] as string[],
  guarded: [] as string[],
  // Made-up words: this also runs in the open-source build.
  words: {
    locked: "locked-word",
    limitLocked: "limit-locked-word",
    limitKept: "limit-kept-word",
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
// The app pickers read a catalogue this page does not need in a test.
vi.mock("@/lib/policy-editor/_components/app-select", () => ({
  AppSelect: () => null,
}));
vi.mock("@/lib/policy-editor/_components/app-tools-picker", () => ({
  AppToolsPicker: () => null,
}));
vi.mock("@dashboard/page-header", () => ({
  PageHeader: ({
    title,
    description,
    action,
  }: {
    title: string;
    description: string;
    action?: React.ReactNode;
  }) => (
    <header>
      <h1>{title}</h1>
      <p>{description}</p>
      {action}
    </header>
  ),
}));

const { OrgRulesPage } = await import("./org-rules-page");
const { V2ApiError } = await import("@/lib/api/v2-client");

const rule = (over: Partial<OrgRule> = {}): OrgRule => ({
  id: "r1",
  priority: 0,
  enabled: true,
  source: "custom",
  name: "No deletes",
  description: null,
  action: "block",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [],
  targets: [
    {
      kind: "network",
      hostPattern: "api.example.com",
      pathPattern: null,
      method: null,
    },
  ],
  createdAt: "2026-11-27T00:00:00.000Z",
  ...over,
});

const refusal = (
  status: number,
  details: { field: string; issue: string; message: string }[] = [],
) =>
  new V2ApiError({
    status,
    code: status === 403 ? "forbidden" : "internal",
    message: "No.",
    details,
    requestId: "req-1",
  });

const show = (rules: OrgRule[] | Error) => {
  if (rules instanceof Error) rulesApi.list.mockRejectedValue(rules);
  else rulesApi.list.mockResolvedValue({ data: rules, nextCursor: null });
  const client = new QueryClient({
    // The hook's own rule stays (one more try after a server error), with
    // no wait before it.
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OrgRulesPage />
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  vi.clearAllMocks();
  gate.locked = [];
  gate.guarded = [];
});

describe("Organization rules", () => {
  it("shows skeleton rows while loading", () => {
    rulesApi.list.mockReturnValue(new Promise(() => undefined));
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <OrgRulesPage />
      </QueryClientProvider>,
    );
    expect(screen.getByText("Loading the rules")).toBeTruthy();
    expect(
      screen.queryByRole("heading", { name: "Organization rules" }),
    ).toBeNull();
  });

  it("says what decides when there is no rule, and offers New rule", async () => {
    show([]);
    expect(await screen.findByText("No organization rules")).toBeTruthy();
    expect(
      screen.getByText("Each service's permission decides on its own."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "New rule" })).toBeTruthy();
  });

  it("shows a failed read with its request id and Try again", async () => {
    show(refusal(500));
    // A server error is asked once more (retryUnlessRefused) before it shows.
    expect(await screen.findByText("Could not load the rules")).toBeTruthy();
    expect(rulesApi.list).toHaveBeenCalledTimes(2);
    expect(screen.getByText("req-1")).toBeTruthy();
    rulesApi.list.mockResolvedValue({ data: [], nextCursor: null });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No organization rules")).toBeTruthy();
  });

  it("shows not found when the API refuses the person", async () => {
    show(refusal(403));
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New rule" })).toBeNull();
  });

  it("lists each rule with its target, whom it covers, what it does and its limit", async () => {
    show([
      rule(),
      rule({
        id: "r2",
        name: "Pay",
        action: "allow",
        requireApproval: true,
      }),
      rule({
        id: "r3",
        name: "Search",
        action: "allow",
        rateLimit: 600,
        rateLimitWindow: "hour",
      }),
    ]);
    const rows = await screen.findAllByRole("row");
    const [, never, ask, allow] = rows;
    expect(within(never!).getByText("api.example.com")).toBeTruthy();
    expect(within(never!).getByText("Every vault")).toBeTruthy();
    expect(within(never!).getByText("Never")).toBeTruthy();
    expect(within(never!).getByText("None")).toBeTruthy();
    expect(within(ask!).getByText("Ask")).toBeTruthy();
    expect(within(allow!).getByText("Allow")).toBeTruthy();
    expect(within(allow!).getByText("600 per hour")).toBeTruthy();
    expect(
      screen.getByText("Changes apply on each agent's next request."),
    ).toBeTruthy();
  });

  it("sends no switch until it is confirmed, naming the rule and its vaults", async () => {
    show([rule()]);
    await userEvent.click(
      await screen.findByRole("switch", { name: "No deletes on" }),
    );
    expect(rulesApi.update).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Switch off No deletes?")).toBeTruthy();
    expect(within(confirm).getByText(/every vault/)).toBeTruthy();
    rulesApi.update.mockResolvedValue(rule({ enabled: false }));
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Switch off" }),
    );
    await waitFor(() =>
      expect(rulesApi.update).toHaveBeenCalledWith("r1", { enabled: false }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("sends nothing when a switch is cancelled", async () => {
    show([rule()]);
    await userEvent.click(
      await screen.findByRole("switch", { name: "No deletes on" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    expect(rulesApi.update).not.toHaveBeenCalled();
  });

  it("deletes only after the confirm, and keeps it open with the reason on a refusal", async () => {
    show([rule()]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Delete" }),
    );
    expect(rulesApi.remove).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Delete No deletes?")).toBeTruthy();
    rulesApi.remove.mockRejectedValue(refusal(500));
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Delete" }),
    );
    expect(
      await within(confirm).findByText(
        "Could not delete the rule. Nothing changed. Try again.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("creates a rule for one host, with no confirm, from the dialog", async () => {
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Matching requests are refused."),
    ).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText("Name"), "Block it");
    await userEvent.type(
      within(dialog).getByLabelText("Host"),
      "api.example.com",
    );
    rulesApi.create.mockResolvedValue(rule());
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    await waitFor(() => expect(rulesApi.create).toHaveBeenCalledTimes(1));
    const [body, key] = rulesApi.create.mock.calls[0] ?? [];
    expect(body).toEqual({
      name: "Block it",
      action: "block",
      requireApproval: false,
      targets: [{ kind: "network", hostPattern: "api.example.com" }],
    });
    expect(typeof key).toBe("string");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("sends every create of one dialog with one key, so a double click or a retry makes one rule", async () => {
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Name"), "Block it");
    await userEvent.type(
      within(dialog).getByLabelText("Host"),
      "api.example.com",
    );
    rulesApi.create.mockRejectedValueOnce(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "A rule with this name exists.",
        details: [],
        requestId: null,
      }),
    );
    await userEvent.dblClick(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    expect(
      await within(dialog).findByText("A rule with this name exists."),
    ).toBeTruthy();
    rulesApi.create.mockResolvedValue(rule());
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const keys = new Set(rulesApi.create.mock.calls.map(([, key]) => key));
    expect(keys.size).toBe(1);
  });

  it("asks again under a new key once the rule changed, or the plan refused it", async () => {
    // The API keeps a refusal under its key: sent again it would answer the
    // same, and another rule under that key is a conflict.
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByLabelText("Name");
    await userEvent.type(name, "Ask first");
    await userEvent.type(
      within(dialog).getByLabelText("Host"),
      "api.example.com",
    );
    const create = within(dialog).getByRole("button", { name: "Create rule" });
    rulesApi.create
      .mockRejectedValueOnce(refusal(422))
      .mockRejectedValueOnce(
        refusal(403, [
          { field: "plan", issue: "plan_required", message: "developer" },
        ]),
      )
      .mockResolvedValueOnce(rule());
    await userEvent.click(create);
    await within(dialog).findByText("No.");
    await userEvent.type(name, "!");
    await userEvent.click(create);
    await within(dialog).findByText(/plan does not include/);
    await userEvent.click(create);
    await waitFor(() => expect(rulesApi.create).toHaveBeenCalledTimes(3));
    const keys = rulesApi.create.mock.calls.map((call) => call[1]);
    expect(new Set(keys).size).toBe(3);
  });

  it("names a rule's vaults in the table, and creates one for chosen vaults", async () => {
    show([rule({ identities: [{ type: "vault", id: "v2" }] })]);
    expect(await screen.findByText("Staging")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "New rule" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Name"), "Prod only");
    await userEvent.type(within(dialog).getByLabelText("Host"), "api.x.com");
    await userEvent.click(
      within(dialog).getByRole("radio", { name: "Chosen vaults" }),
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    expect(within(dialog).getByText("Choose at least one vault.")).toBeTruthy();
    expect(rulesApi.create).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Vaults" }),
    );
    await userEvent.click(
      await screen.findByRole("checkbox", { name: "Prod" }),
    );
    await userEvent.keyboard("{Escape}");
    rulesApi.create.mockResolvedValue(rule());
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Create rule",
      }),
    );
    await waitFor(() => expect(rulesApi.create).toHaveBeenCalledTimes(1));
    expect(rulesApi.create.mock.calls[0]?.[0]).toMatchObject({
      identities: [{ type: "vault", id: "v1" }],
    });
  });

  it("offers a limit under Allow only, and sends it", async () => {
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText("Limit how often")).toBeNull();
    await userEvent.click(within(dialog).getByRole("radio", { name: "Ask" }));
    expect(
      within(dialog).getByText("A limit applies to Allow rules."),
    ).toBeTruthy();
    expect(within(dialog).queryByLabelText("Limit how often")).toBeNull();
    await userEvent.click(within(dialog).getByRole("radio", { name: "Allow" }));
    await userEvent.click(within(dialog).getByLabelText("Limit how often"));
    expect(
      within(dialog).getByText(
        "Over the limit, a request is refused and costs no credit. Counted for each agent session.",
      ),
    ).toBeTruthy();
    await userEvent.type(within(dialog).getByLabelText("Name"), "Slow");
    await userEvent.type(within(dialog).getByLabelText("Host"), "api.x.com");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    expect(within(dialog).getByText("At least 1")).toBeTruthy();
    expect(rulesApi.create).not.toHaveBeenCalled();
    await userEvent.type(within(dialog).getByLabelText("Requests"), "600");
    rulesApi.create.mockResolvedValue(rule());
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    await waitFor(() => expect(rulesApi.create).toHaveBeenCalledTimes(1));
    expect(rulesApi.create.mock.calls[0]?.[0]).toMatchObject({
      action: "allow",
      rateLimit: 600,
      rateLimitWindow: "hour",
    });
  });

  it("with limits locked, locks the switch and opens the upgrade instead", async () => {
    gate.locked = ["policy.rate_limit"];
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Allow" }));
    expect(within(dialog).getByText(gate.words.limitLocked)).toBeTruthy();
    const limit = within(dialog).getByLabelText("Limit how often");
    expect(limit).toHaveAccessibleDescription(gate.words.limitLocked);
    await userEvent.click(limit);
    expect(gate.guarded).toEqual(["policy.rate_limit"]);
    expect(limit.getAttribute("aria-checked")).toBe("false");
    expect(within(dialog).queryByLabelText("Requests")).toBeNull();
    await userEvent.click(
      within(dialog).getByRole("button", { name: gate.words.seeOptions }),
    );
    expect(gate.guarded).toEqual(["policy.rate_limit", "policy.rate_limit"]);
  });

  it("with approvals locked, Ask opens the upgrade and is not picked", async () => {
    gate.locked = ["policy.manual_approval"];
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    const ask = within(dialog).getByRole("radio", { name: "Ask" });
    expect(ask).toHaveAccessibleDescription(gate.words.approvalLocked);
    await userEvent.click(ask);
    expect(gate.guarded).toEqual(["policy.manual_approval"]);
    expect(ask).not.toBeChecked();
    // What a new rule starts at.
    expect(within(dialog).getByRole("radio", { name: "Never" })).toBeChecked();
  });

  it("with approvals locked, a rule saved as Ask can leave it and come back", async () => {
    gate.locked = ["policy.manual_approval"];
    show([rule({ action: "allow", requireApproval: true })]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(gate.words.approvalKept)).toBeTruthy();
    const ask = within(dialog).getByRole("radio", { name: "Ask" });
    await userEvent.click(within(dialog).getByRole("radio", { name: "Never" }));
    expect(ask).not.toBeChecked();
    await userEvent.click(ask);
    expect(ask).toBeChecked();
    expect(gate.guarded).toEqual([]);
  });

  it("with limits locked, renames a limited rule without sending its limit", async () => {
    gate.locked = ["policy.rate_limit"];
    show([rule({ action: "allow", rateLimit: 600, rateLimitWindow: "hour" })]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(gate.words.limitKept)).toBeTruthy();
    expect(
      (within(dialog).getByLabelText("Requests") as HTMLInputElement).disabled,
    ).toBe(true);
    const name = within(dialog).getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Slow");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Save rule" }),
    );
    rulesApi.update.mockResolvedValue(rule({ name: "Slow" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Save",
      }),
    );
    await waitFor(() => expect(rulesApi.update).toHaveBeenCalledTimes(1));
    const body = rulesApi.update.mock.calls[0]?.[1];
    expect(body).toMatchObject({ name: "Slow", action: "allow" });
    expect(body).not.toHaveProperty("rateLimit");
    expect(body).not.toHaveProperty("rateLimitWindow");
    expect(gate.guarded).toEqual([]);
  });

  it("with limits locked, still turns a rule's limit off", async () => {
    gate.locked = ["policy.rate_limit"];
    show([rule({ action: "allow", rateLimit: 600, rateLimitWindow: "hour" })]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByLabelText("Limit how often"));
    expect(gate.guarded).toEqual([]);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Save rule" }),
    );
    rulesApi.update.mockResolvedValue(rule());
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Save",
      }),
    );
    await waitFor(() => expect(rulesApi.update).toHaveBeenCalledTimes(1));
    expect(rulesApi.update.mock.calls[0]?.[1]).toMatchObject({
      rateLimit: null,
      rateLimitWindow: null,
    });
  });

  it("asks for the name and host in place, and sends nothing", async () => {
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Create rule" }),
    );
    expect(within(dialog).getByText("Give the rule a name.")).toBeTruthy();
    expect(
      within(dialog).getByText("Name the host the rule is about."),
    ).toBeTruthy();
    expect(rulesApi.create).not.toHaveBeenCalled();
  });

  it("says under Allow that it never opens more than the service allows", async () => {
    show([]);
    await userEvent.click(
      await screen.findByRole("button", { name: "New rule" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Allow" }));
    expect(
      within(dialog).getByText(
        "Allow only carries a rate limit. It never opens what a service's permission blocks.",
      ),
    ).toBeTruthy();
  });

  it("saves an edit only after the confirm, and never sends who the rule names", async () => {
    show([rule({ identities: [{ type: "group", id: "g1" }] })]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "No writes");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Save rule" }),
    );
    expect(rulesApi.update).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("Save No deletes?")).toBeTruthy();
    expect(
      within(confirm).getByText(/every vault, for 1 named person or group/),
    ).toBeTruthy();
    rulesApi.update.mockResolvedValue(rule({ name: "No writes" }));
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Save" }),
    );
    await waitFor(() => expect(rulesApi.update).toHaveBeenCalledTimes(1));
    const [id, body] = rulesApi.update.mock.calls[0] ?? [];
    expect(id).toBe("r1");
    expect(body).toMatchObject({ name: "No writes", action: "block" });
    expect(body).not.toHaveProperty("identities");
  });

  it("keeps a target it cannot draw and does not send it", async () => {
    show([
      rule({
        targets: [
          {
            kind: "network",
            hostPattern: "x.io",
            pathPattern: null,
            method: "POST",
          },
        ],
      }),
    ]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Actions for No deletes" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("Made elsewhere. Saving keeps it as it is."),
    ).toBeTruthy();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Save rule" }),
    );
    rulesApi.update.mockResolvedValue(rule());
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Save",
      }),
    );
    await waitFor(() => expect(rulesApi.update).toHaveBeenCalledTimes(1));
    expect(rulesApi.update.mock.calls[0]?.[1]).not.toHaveProperty("targets");
  });
});
