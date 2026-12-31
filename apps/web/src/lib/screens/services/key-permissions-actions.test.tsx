// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import { V2ApiError } from "@/lib/api/v2-client";

const api = vi.hoisted(() => ({ refreshPermissions: vi.fn() }));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  refreshPermissions: api.refreshPermissions,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const { toast } = await import("sonner");
const { KeyPermissionsActions } = await import("./key-permissions-actions");
const { RefreshPermissionsButton } =
  await import("./refresh-permissions-button");

const HREF =
  "https://console.aws.amazon.com/iam/home#/users/details/dana?section=permissions";

const show = (page: string | null = HREF, linkText: string | null = null) => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <KeyPermissionsActions
        refresh={<RefreshPermissionsButton serviceId="svc1" appName="AWS" />}
        keyPermissions={{ page, linkText }}
      />
    </QueryClientProvider>,
  );
  return client;
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("what to do about a key's missing permissions", () => {
  it("Add permissions opens the app where they are set, in a new tab", () => {
    show();
    const link = screen.getByRole("link", { name: "Add permissions" });
    expect(link).toHaveAttribute("href", HREF);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
  });

  // PagerDuty: there is no permission to add, and the page is about roles.
  it("says the app's own words for the link when it has some", () => {
    show(HREF, "About roles");
    expect(screen.getByRole("link", { name: "About roles" })).toHaveAttribute(
      "href",
      HREF,
    );
    expect(screen.queryByRole("link", { name: "Add permissions" })).toBeNull();
  });

  // Navan: no address where a key's permissions are set.
  it("offers the refresh alone for an app with no page to open", () => {
    show(null);
    expect(
      screen.getByRole("button", { name: "Refresh permissions" }),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add permissions" })).toBeNull();
  });

  it("the small button comes first, and reads the permissions again", async () => {
    const read = { service: "allow", tools: [], notGranted: [] };
    api.refreshPermissions.mockResolvedValue(read);
    const client = show();
    const refresh = screen.getByRole("button", { name: "Refresh permissions" });
    const link = screen.getByRole("link", { name: "Add permissions" });
    expect(
      refresh.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(refresh);
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("AWS permissions refreshed"),
    );
    expect(api.refreshPermissions.mock.calls[0]?.[0]).toBe("svc1");
    // The answer is shown without asking again.
    expect(
      client.getQueryData(queryKeysFor({}).v2.permissions.detail("svc1")),
    ).toEqual(read);
  });

  it.each([
    [
      503,
      "AWS did not say what this key can do. The key may not be allowed to read its own permissions.",
    ],
    [
      429,
      "This key's permissions are already being read. Try again in a moment.",
    ],
  ])("says why it was refused with a %i", async (status, words) => {
    api.refreshPermissions.mockRejectedValue(
      new V2ApiError({
        status,
        code: null,
        message: "",
        details: [],
        requestId: null,
      }),
    );
    show();
    await userEvent.click(
      screen.getByRole("button", { name: "Refresh permissions" }),
    );
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words));
  });

  // The browser takes the keyboard off a disabled button, so this one is
  // only marked, and a second press while it works asks nothing.
  it("keeps the keyboard while it works, and asks once", async () => {
    let answer: (read: object) => void = () => {};
    api.refreshPermissions.mockReturnValue(
      new Promise((resolve) => (answer = resolve)),
    );
    show();
    const refresh = screen.getByRole("button", { name: "Refresh permissions" });
    refresh.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(refresh).toHaveAttribute("aria-disabled", "true"),
    );
    expect(refresh).not.toHaveAttribute("disabled");
    await userEvent.keyboard("{Enter}");
    expect(api.refreshPermissions).toHaveBeenCalledTimes(1);
    answer({ service: "allow", tools: [], notGranted: [] });
    await waitFor(() =>
      expect(refresh).toHaveAttribute("aria-disabled", "false"),
    );
    expect(refresh).toHaveFocus();
  });

  it("says so when OneCLI does not answer, and keeps what is shown", async () => {
    api.refreshPermissions.mockRejectedValue(new Error("network"));
    const client = show();
    const key = queryKeysFor({}).v2.permissions.detail("svc1");
    client.setQueryData(key, { kept: true });
    await userEvent.click(
      screen.getByRole("button", { name: "Refresh permissions" }),
    );
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not read this key's permissions from AWS. Try again in a moment.",
      ),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(client.getQueryData(key)).toEqual({ kept: true });
  });
});
