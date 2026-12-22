// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";

const state = vi.hoisted(() => ({
  me: null as unknown,
  rename: vi.fn(),
  remove: vi.fn(),
  getMe: vi.fn(),
  push: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-me", () => ({ useMe: () => state.me }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("sonner", () => ({ toast: { success: state.toast } }));
// Leaving is the build's (`@private/org-leave`, tested with it): here, only
// what General hands it.
const leaveCard = vi.hoisted(() => vi.fn(() => null));
vi.mock("@private/org-leave", () => ({ LeaveOrgCard: leaveCard }));
// The /v2 client is the boundary: the hooks' own logic (where to go after a
// delete, the default-org cookie) runs for real.
vi.mock("@/lib/api/v2-org", () => ({
  rename: (...args: unknown[]) => state.rename(...args),
  remove: (...args: unknown[]) => state.remove(...args),
  setLogo: vi.fn(),
  removeLogo: vi.fn(),
}));
vi.mock("@/lib/api/me", () => ({ get: () => state.getMe() }));

const { OrgGeneralScreen } = await import("./org-general-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");

const meWith = (role: "owner" | "admin" | "member"): Me => ({
  user: { id: "u1", email: "s@x", name: "Sam", signsInWithEmail: false },
  organizations: [
    { id: "o1", name: "Acme", slug: "acme", role, logoUrl: null },
  ],
  activeOrganizationId: "o1",
});

const draw = (role: "owner" | "admin" | "member") => {
  state.me = {
    isPending: false,
    isError: false,
    data: meWith(role),
  };
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OrgGeneralScreen orgId="o1" />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  state.rename.mockReset();
  state.remove.mockReset();
  state.getMe.mockReset();
  state.push.mockReset();
  state.toast.mockReset();
  leaveCard.mockClear();
  document.cookie = "onecli-default-org=;path=/;max-age=0";
});

const drawMe = (me: unknown) => {
  state.me = me;
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <OrgGeneralScreen orgId="o1" />
    </QueryClientProvider>,
  );
};

describe("Settings > General: reading /v2/me", () => {
  it("shows a skeleton while /v2/me loads", () => {
    drawMe({ isPending: true, isError: false });
    expect(screen.getByText("Loading settings")).toBeInTheDocument();
    expect(screen.queryByLabelText("Organization name")).toBeNull();
  });

  it("shows a failed read with its request id, and retries it", async () => {
    const refetch = vi.fn();
    drawMe({
      isPending: false,
      isError: true,
      isFetching: false,
      refetch,
      error: new V2ApiError({
        status: 500,
        code: "internal",
        message: "boom",
        details: [],
        requestId: "req-9",
      }),
    });
    expect(screen.getByText("Could not load this page")).toBeVisible();
    expect(screen.getByText(/req-9/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("is not found for an organization the person is not in", () => {
    drawMe({
      isPending: false,
      isError: false,
      data: { ...meWith("owner"), organizations: [] },
    });
    expect(screen.getByRole("heading", { name: "Not found" })).toBeVisible();
  });
});

describe("Settings > General", () => {
  it("shows a member the name, read only, and leaving, not deleting", () => {
    draw("member");
    expect(screen.getByLabelText("Organization name")).toHaveAttribute(
      "readonly",
    );
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(
      screen.getByText(/The organization's name, .*and leaving it\./),
    ).toBeVisible();
    expect(leaveCard).toHaveBeenLastCalledWith(
      { orgId: "o1", orgName: "Acme", isOwner: false },
      undefined,
    );
    expect(
      screen.queryByRole("button", { name: "Delete organization" }),
    ).toBeNull();
  });

  it("shows an admin the name, read only, and leaving, not deleting", () => {
    draw("admin");
    expect(screen.getByLabelText("Organization name")).toHaveAttribute(
      "readonly",
    );
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(leaveCard).toHaveBeenLastCalledWith(
      { orgId: "o1", orgName: "Acme", isOwner: false },
      undefined,
    );
    expect(
      screen.queryByRole("button", { name: "Delete organization" }),
    ).toBeNull();
  });

  it("shows the owner leaving as an owner, and deleting", () => {
    draw("owner");
    expect(
      screen.getByText(/The organization's name, .*and deleting it\./),
    ).toBeVisible();
    expect(leaveCard).toHaveBeenLastCalledWith(
      { orgId: "o1", orgName: "Acme", isOwner: true },
      undefined,
    );
    expect(
      screen.getByRole("region", { name: "Delete organization" }),
    ).toBeVisible();
  });

  it("lets the owner rename, trimmed", async () => {
    state.rename.mockResolvedValue({ id: "o1", name: "Acme 2", slug: "acme" });
    draw("owner");
    const field = screen.getByLabelText("Organization name");
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "  Acme 2 ");
    await userEvent.click(save);
    expect(state.rename).toHaveBeenCalledWith("o1", "Acme 2");
  });

  it("takes a unicode name as typed, trimmed", async () => {
    state.rename.mockResolvedValue({
      id: "o1",
      name: "日本 Ünïcode",
      slug: "acme",
    });
    draw("owner");
    const field = screen.getByLabelText("Organization name");
    await userEvent.clear(field);
    await userEvent.type(field, " 日本 Ünïcode ");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(state.rename).toHaveBeenCalledWith("o1", "日本 Ünïcode");
  });

  it("sends one rename while the first is on its way", async () => {
    state.rename.mockReturnValue(new Promise(() => undefined));
    draw("owner");
    const field = screen.getByLabelText("Organization name");
    await userEvent.type(field, " 2");
    const form = field.closest("form")!;
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    form.requestSubmit();
    expect(state.rename).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: /Saving/ })).toBeDisabled();
  });

  it("shows a refused rename and clears it once the name changes", async () => {
    state.rename.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "That name is taken",
        details: [],
        requestId: null,
      }),
    );
    draw("owner");
    const field = screen.getByLabelText("Organization name");
    await userEvent.type(field, " 2");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That name is taken",
    );
    await userEvent.type(field, "3");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses an empty name before asking the server", async () => {
    draw("owner");
    await userEvent.clear(screen.getByLabelText("Organization name"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "A name is 1 to 255 characters.",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("deletes only once the owner types the name, then goes to the next org", async () => {
    state.remove.mockResolvedValue(undefined);
    // After the delete, /v2/me lists the person's remaining orgs. A stale
    // cookie for the deleted org is ignored.
    document.cookie = "onecli-default-org=o1;path=/";
    state.getMe.mockResolvedValue({
      ...meWith("owner"),
      organizations: [{ id: "o2", name: "Two", slug: "two", role: "member" }],
    });
    draw("owner");
    await userEvent.click(
      screen.getByRole("button", { name: "Delete organization" }),
    );
    const dialog = screen.getByRole("alertdialog");
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Delete organization",
    );
    expect(confirm).toBeDisabled();
    await userEvent.type(
      screen.getByLabelText("Type the name to confirm"),
      "Acm",
    );
    expect(confirm).toBeDisabled();
    await userEvent.type(
      screen.getByLabelText("Type the name to confirm"),
      "e",
    );
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm!);
    expect(state.remove).toHaveBeenCalledWith("o1");
    await vi.waitFor(() => expect(state.push).toHaveBeenCalledWith("/o/o2"));
    expect(document.cookie).toContain("onecli-default-org=o2");
    expect(state.toast).toHaveBeenCalledWith("Acme deleted");
    // The dialog stays, locked, until the next page replaces this one.
    expect(
      Array.from(dialog.querySelectorAll("button")).map((b) => [
        b.textContent,
        b.disabled,
      ]),
    ).toEqual([
      ["Cancel", true],
      ["Deleting…", true],
    ]);
  });

  it("after deleting the last org, goes to make one and clears the cookie", async () => {
    state.remove.mockResolvedValue(undefined);
    document.cookie = "onecli-default-org=o1;path=/";
    state.getMe.mockResolvedValue({ ...meWith("owner"), organizations: [] });
    draw("owner");
    await userEvent.click(
      screen.getByRole("button", { name: "Delete organization" }),
    );
    await userEvent.type(
      screen.getByLabelText("Type the name to confirm"),
      "Acme",
    );
    const dialog = screen.getByRole("alertdialog");
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Delete organization",
    );
    await userEvent.click(confirm!);
    await vi.waitFor(() =>
      expect(state.push).toHaveBeenCalledWith("/create-org"),
    );
    expect(document.cookie).not.toContain("onecli-default-org=o1");
  });

  it("shows a refusal in the dialog and stays", async () => {
    state.remove.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: "forbidden",
        message: "Only the organization owner can delete it",
        details: [],
        requestId: null,
      }),
    );
    draw("owner");
    await userEvent.click(
      screen.getByRole("button", { name: "Delete organization" }),
    );
    await userEvent.type(
      screen.getByLabelText("Type the name to confirm"),
      "Acme",
    );
    const dialog = screen.getByRole("alertdialog");
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Delete organization",
    );
    await userEvent.click(confirm!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only the organization owner can delete it",
    );
    expect(state.push).not.toHaveBeenCalled();
    expect(state.getMe).not.toHaveBeenCalled();
  });
});
