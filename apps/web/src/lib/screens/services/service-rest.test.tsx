// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmKeyRest } from "@/lib/api/v2-llm-key-rests";

// The top of an LLM key's Details while it rests, and Wake now.

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const api = vi.hoisted(() => ({
  getLlmKeyRests: vi.fn<(vaultId: string) => Promise<LlmKeyRest[]>>(),
  wakeLlmKey: vi.fn<(vaultId: string, serviceId: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-llm-key-rests", () => api);

const { ServiceRest } = await import("./service-rest");
const { V2ApiError } = await import("@/lib/api/v2-client");

const KEY = {
  id: "svc1",
  kind: "llm_key" as const,
  name: "Claude account (ada@example.com)",
  vaultId: "v1",
};

const rest = (inMs: number, reason: LlmKeyRest["reason"] = null) => ({
  serviceId: "svc1",
  provider: "anthropic" as const,
  until: new Date(Date.now() + inMs).toISOString(),
  reason,
});

const show = (service: Parameters<typeof ServiceRest>[0]["service"] = KEY) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ServiceRest service={service} />
    </QueryClientProvider>,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("a resting LLM key's Details", () => {
  it("says until when, why, and what agents get meanwhile", async () => {
    api.getLlmKeyRests.mockResolvedValue([
      rest(60 * 60 * 1000, "plan_limit_reached"),
    ]);
    show();
    expect(await screen.findByText(/^Resting until .+\.$/)).toBeInTheDocument();
    expect(
      screen.getByText(
        "Its usage limit was reached. Agents get the next key until then.",
      ),
    ).toBeInTheDocument();
  });

  it("says no reason when none is known", async () => {
    api.getLlmKeyRests.mockResolvedValue([rest(60_000)]);
    show();
    expect(
      await screen.findByText("Agents get the next key until then."),
    ).toBeInTheDocument();
  });

  it("is nothing for a key that is not resting, or another kind", async () => {
    api.getLlmKeyRests.mockResolvedValue([]);
    const { container } = show();
    await waitFor(() => expect(api.getLlmKeyRests).toHaveBeenCalledWith("v1"));
    expect(container).toBeEmptyDOMElement();
    api.getLlmKeyRests.mockClear();
    const other = show({ ...KEY, kind: "api_key" });
    expect(other.container).toBeEmptyDOMElement();
    expect(api.getLlmKeyRests).not.toHaveBeenCalled();
  });

  it("drops a rest whose time passed, with no new read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getLlmKeyRests.mockResolvedValue([rest(5_000)]);
    show();
    await screen.findByRole("button", { name: "Wake now" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(screen.queryByRole("button", { name: "Wake now" })).toBeNull();
    expect(api.getLlmKeyRests).toHaveBeenCalledTimes(1);
  });

  it("shows no rest while the rests cannot be read, not the last answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    api.getLlmKeyRests.mockResolvedValueOnce([rest(60 * 60 * 1000)]);
    api.getLlmKeyRests.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: "unavailable",
        message: "The gateway could not be reached.",
        details: [],
        requestId: null,
      }),
    );
    show();
    await screen.findByRole("button", { name: "Wake now" });
    // The minute's read fails: the key may have woken elsewhere.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(api.getLlmKeyRests).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Wake now" })).toBeNull(),
    );
  });

  it("wakes the key: Waking... while it goes, a toast, and the rests read again", async () => {
    api.getLlmKeyRests.mockResolvedValueOnce([rest(60_000)]);
    api.getLlmKeyRests.mockResolvedValue([]);
    let done = () => {};
    api.wakeLlmKey.mockImplementation(
      () => new Promise<void>((resolve) => (done = resolve)),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Wake now" }),
    );
    expect(api.wakeLlmKey).toHaveBeenCalledWith("v1", "svc1");
    expect(screen.getByRole("button", { name: "Waking..." })).toBeDisabled();
    await act(async () => done());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Wak/ })).toBeNull(),
    );
    expect(toast.success).toHaveBeenCalledWith(
      "Claude account (ada@example.com) is back in the order for the next call",
    );
    expect(api.getLlmKeyRests).toHaveBeenCalledTimes(2);
  });

  it("says where it was pressed when the wake is not confirmed, and reads the rests again", async () => {
    api.getLlmKeyRests.mockResolvedValue([rest(60_000)]);
    api.wakeLlmKey.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: "unavailable",
        message: "The gateway cannot be reached.",
        details: [],
        requestId: "req-1",
      }),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Wake now" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm the key woke. Check again in a moment.",
    );
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(api.getLlmKeyRests).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Wake now" })).toBeEnabled();
  });
});
