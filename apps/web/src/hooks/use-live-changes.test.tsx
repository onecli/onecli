// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { watchChanges } from "@/lib/live/watch-changes";
import { useLiveChanges } from "./use-live-changes";

let scope = { organizationId: "team" };
vi.mock("@/providers/api-scope-provider", () => ({ useApiScope: () => scope }));
vi.mock("@/lib/live/watch-changes", () => ({ watchChanges: vi.fn() }));

it("keeps one stream for the visible organization and closes it on unmount", () => {
  const client = new QueryClient();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const { rerender, unmount } = renderHook(useLiveChanges, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  const calls = vi.mocked(watchChanges).mock.calls;
  rerender();
  expect(calls).toHaveLength(1);
  expect(calls[0]![0].organizationId).toBe("team");
  scope = { organizationId: "other" };
  rerender();
  expect(calls[0]![0].signal.aborted).toBe(true);
  expect(calls[1]![0].organizationId).toBe("other");
  visibility.mockReturnValue("hidden");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(calls[1]![0].signal.aborted).toBe(true);
  expect(calls).toHaveLength(2);
  visibility.mockReturnValue("visible");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(calls[2]![0].signal.aborted).toBe(false);
  unmount();
  expect(calls[2]![0].signal.aborted).toBe(true);
  visibility.mockRestore();
});
