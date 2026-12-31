// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARRIVAL_POLL_MS } from "@/hooks/use-poll-until-found";
import type { Device } from "@/lib/api/v2-devices";
import type { Key } from "@/lib/api/v2-keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";

vi.mock("next/image", () => ({
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}));
vi.mock("@/lib/api-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));
const replace = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
const auth = vi.hoisted(() => ({
  isAuthenticated: true,
  isLoading: false,
  user: { id: "u1", email: "alex@example.com" },
}));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));
const devices = vi.hoisted(() => ({
  listDevices:
    vi.fn<
      (cursor?: string | null, limit?: number) => Promise<V2Page<Device>>
    >(),
}));
vi.mock("@/lib/api/v2-devices", () => devices);
// The person's API keys: onboarding must not read them as a sign-in.
const keys = vi.hoisted(() => ({
  list: vi.fn<(cursor?: string | null) => Promise<V2Page<Key>>>(),
}));
vi.mock("@/lib/api/v2-keys", () => keys);
const vaults = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaults);
const { OnboardingFlow } = await import("./onboarding-flow");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { aDevice } = await import("@/lib/account/devices/device-fixtures");
const AFTER = "2026-11-30T10:00:01.000Z";
const BEFORE = "2026-11-30T09:59:59.000Z";
const DEVICE: Device = aDevice({ createdAt: AFTER });
let client: QueryClient;
const show = (vaultId = "v1", fromTerminal = false) => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <OnboardingFlow
        orgId="o1"
        vaultId={vaultId}
        fromTerminal={fromTerminal}
      />
    </QueryClientProvider>,
  );
};
const progress = () =>
  within(screen.getByRole("region", { name: "Connection progress" }));

/** The line that asks for the approval, read whole: its command is in
 *  code font, a child of its own. */
const approveLine = (_: string, el: Element | null) =>
  el?.tagName === "P" &&
  el.textContent === "Approve the link onecli login shows.";

/** Moves the faked clock to the check's next poll, with no real wait. */
const nextPoll = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS);
  });

beforeEach(() => {
  auth.isAuthenticated = true;
  auth.isLoading = false;
  vaults.get.mockResolvedValue(
    aVault({
      name: "Engineering",
      slug: "engineering",
      serviceCount: 1,
      createdAt: BEFORE,
    }),
  );
  devices.listDevices.mockResolvedValue({ data: [], nextCursor: null });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const mock of [
    ...Object.values(devices),
    ...Object.values(keys),
    ...Object.values(vaults),
    replace,
  ])
    mock.mockReset();
});

describe("the first-run page", () => {
  it("shows the two CLI lines, the agent's prompt under them, and one waiting line", async () => {
    show();
    expect(
      screen.getByRole("heading", { level: 1, name: "Set up the CLI" }),
    ).toBeVisible();
    expect(
      screen.getByRole("textbox", { name: "Install the CLI" }),
    ).toHaveValue("curl -fsSL https://onecli.sh/cli/install | sh");
    // A self-host's sign-in names the API the browser reaches.
    expect(screen.getByRole("textbox", { name: "Sign in" })).toHaveValue(
      "ONECLI_API_HOST=https://api.example.test onecli login",
    );
    const agentWay = within(
      screen.getByRole("region", { name: "Or let your coding agent do it" }),
    );
    expect(agentWay.getByLabelText("Prompt")).toHaveTextContent(
      "https://onecli.sh/docs/quickstart.md",
    );
    await waitFor(() => expect(devices.listDevices).toHaveBeenCalled());
    // The sign-in alone: a service and a session are Get started's.
    expect(progress().queryByRole("list")).toBeNull();
    expect(
      progress().getByText("Waiting for the CLI to sign in"),
    ).toBeVisible();
    expect(screen.queryByText("Agent session started")).toBeNull();
    expect(screen.queryByText("First call made")).toBeNull();
    // Skipping opens the vault itself, with no hop through a redirect.
    expect(screen.getByRole("link", { name: "Skip for now" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1",
    );
    // Nothing in the waiting line leaves the page or asks for a click.
    expect(progress().queryAllByRole("link")).toHaveLength(0);
    expect(progress().queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByText(/by hand/i)).toBeNull();
    expect(
      screen.getByRole("region", { name: "Connection progress" }),
    ).toHaveAttribute("aria-live", "polite");
    expect(replace).not.toHaveBeenCalled();
  });
  it("copies exactly the visible prompt, with no wait-screen transition", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    show();
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(write).toHaveBeenCalledWith(
      screen.getByLabelText("Prompt").textContent,
    );
    expect(
      screen.getByRole("region", { name: "Connection progress" }),
    ).toBeVisible();
  });
  it("offers copying by hand when clipboard access fails", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(
      new Error("denied"),
    );
    show();
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "copy it by hand",
    );
  });
  // Signing in makes a device. An API key does not count.
  it("opens the vault once the person has a signed-in device, whatever keys they hold", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // A live API key: not a device.
    keys.list.mockResolvedValue({
      data: [
        {
          id: "k1",
          name: "Terminal",
          permissions: ["manage"],
          createdVia: "api",
          createdAt: AFTER,
          expiresAt: null,
          lastUsedAt: null,
          authKeyCount: 0,
        },
      ],
      nextCursor: null,
    });
    show();
    await waitFor(() => expect(devices.listDevices).toHaveBeenCalled());
    await nextPoll();
    // The step asks for the approval once a check found none.
    expect(await progress().findByText(approveLine)).toBeVisible();
    expect(
      screen.getByText("Run these in your terminal, then approve the sign-in."),
    ).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
    devices.listDevices.mockResolvedValue({
      data: [DEVICE],
      nextCursor: null,
    });
    await nextPoll();
    // Signed in: the page opens the vault, where Get started is.
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/o/o1/v/v1"));
    expect(progress().getByText("Signed in from your terminal")).toBeVisible();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
    expect(screen.queryByText(/approve/i)).toBeNull();
    // The vault is opening: there is nothing left to skip.
    expect(screen.queryByRole("link", { name: "Skip for now" })).toBeNull();
  });
  it("opens the vault at once for a person whose terminal is signed in already", async () => {
    devices.listDevices.mockResolvedValue({
      data: [{ ...DEVICE, createdAt: BEFORE }],
      nextCursor: null,
    });
    show();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/o/o1/v/v1"));
  });
  it("never asks to approve a sign-in it has not checked yet: the terminal may be signed in already", async () => {
    let answer: (page: V2Page<Device>) => void = () => {};
    devices.listDevices.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(devices.listDevices).toHaveBeenCalled());
    expect(
      progress().getByText("Waiting for the CLI to sign in"),
    ).toBeVisible();
    expect(progress().queryByText(/approve/i)).toBeNull();
    answer({ data: [DEVICE], nextCursor: null });
    expect(
      await progress().findByText("Signed in from your terminal"),
    ).toBeVisible();
    expect(screen.queryByText(/approve/i)).toBeNull();
  });
  it("says the sign-in is done when the approval page sent the person on, and waits for the check before it opens the vault", async () => {
    devices.listDevices.mockReturnValue(new Promise(() => {}));
    show("v1", true);
    await waitFor(() => expect(devices.listDevices).toHaveBeenCalled());
    expect(
      screen.getByRole("heading", { name: "You are signed in" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Prompt")).toBeNull();
    expect(progress().getByText("Signed in from your terminal")).toBeVisible();
    expect(screen.queryByText(/approve/i)).toBeNull();
    expect(screen.queryByRole("link", { name: "Skip for now" })).toBeNull();
    // The approval page's word is only words: the check opens the vault.
    expect(replace).not.toHaveBeenCalled();
  });
  it("goes by the check over the address: a sign-in that is not there is asked for", async () => {
    show("v1", true);
    expect(await progress().findByText(approveLine)).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Set up the CLI" }),
    ).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
  });
  it("stops polling after ten minutes, quietly, and asks again when the person comes back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    show();
    await waitFor(() => expect(devices.listDevices).toHaveBeenCalled());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_010);
    });
    expect(screen.queryByText(/stopped checking/)).toBeNull();
    expect(progress().getByText("Not signed in yet")).toBeVisible();
    const count = () => devices.listDevices.mock.calls.length;
    const stopped = count();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(count()).toBe(stopped);
    expect(progress().queryByRole("button")).toBeNull();
    expect(progress().queryByRole("link")).toBeNull();

    // Back from the terminal: the page asks again at once, and keeps
    // asking for another ten minutes.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(2_500);
    });
    const resumed = count();
    expect(resumed).toBeGreaterThan(stopped);
    expect(progress().getByText(approveLine)).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(count()).toBeGreaterThan(resumed);
  });
  it("shows a retrying read error without losing the prompt", async () => {
    devices.listDevices.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: null,
        message: "no",
        details: [],
        requestId: "r1",
      }),
    );
    show();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Could not check just now",
    );
    expect(screen.getByLabelText("Prompt")).toBeVisible();
  });
  it.each([403, 404])(
    "draws the same Not found for vault refusal %s and never polls",
    async (status) => {
      vaults.get.mockRejectedValue(
        new V2ApiError({
          status,
          code: null,
          message: "no",
          details: [],
          requestId: null,
        }),
      );
      show();
      expect(await screen.findByText("Not found")).toBeVisible();
      expect(devices.listDevices).not.toHaveBeenCalled();
    },
  );
  it("redirects signed-out visitors and asks for nothing", async () => {
    auth.isAuthenticated = false;
    show();
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/auth/login"));
    expect(vaults.get).not.toHaveBeenCalled();
    expect(devices.listDevices).not.toHaveBeenCalled();
  });
  it("makes no calls for an address without a vault", () => {
    show("");
    expect(screen.getByText("Not found")).toBeVisible();
    expect(vaults.get).not.toHaveBeenCalled();
    expect(devices.listDevices).not.toHaveBeenCalled();
  });
});
