// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A vault link starts its page's first reads when the person shows they
 * are about to open it: a pointer that rests, or the keyboard landing on
 * it. A pointer sweeping past asks for nothing.
 */

const api = vi.hoisted(() => ({
  get: vi.fn(async (id: string) => ({ id, name: `Vault ${id}` })),
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
vi.mock("@/lib/api/v2-vaults", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-vaults")>()),
  get: api.get,
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  list: api.list,
}));

// What a vault card spreads its handlers on: `next/link` (a plain anchor in
// the test, to keep the router out of it).
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));

const { useVaultIntent, VAULT_INTENT_MS } = await import("./use-vault-intent");
const { queryKeysFor } = await import("@/lib/api/keys");
// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});
const { default: Link } = await import("next/link");

const Links = () => {
  const intent = useVaultIntent();
  return (
    <>
      <Link href="/o/o1/v/v1" {...intent("v1")}>
        One
      </Link>
      <Link href="/o/o1/v/v2" {...intent("v2")}>
        Two
      </Link>
    </>
  );
};

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30_000 } },
  });
  render(
    <QueryClientProvider client={client}>
      <Links />
    </QueryClientProvider>,
  );
  return client;
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.get.mockClear();
  api.list.mockClear();
});

describe("useVaultIntent", () => {
  it("a pointer that rests reads the vault and its first page of services", async () => {
    show();
    fireEvent.pointerEnter(screen.getByText("One"));
    expect(api.get).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(VAULT_INTENT_MS));
    expect(api.get).toHaveBeenCalledWith("v1");
    expect(api.list).toHaveBeenCalledWith("v1", null);
  });

  it("a pointer sweeping past asks for nothing", async () => {
    show();
    fireEvent.pointerEnter(screen.getByText("One"));
    fireEvent.pointerLeave(screen.getByText("One"));
    fireEvent.pointerEnter(screen.getByText("Two"));
    fireEvent.pointerLeave(screen.getByText("Two"));
    await act(() => vi.advanceTimersByTimeAsync(VAULT_INTENT_MS * 2));
    expect(api.get).not.toHaveBeenCalled();
    expect(api.list).not.toHaveBeenCalled();
  });

  it("the keyboard landing on a link reads at once", async () => {
    show();
    fireEvent.focus(screen.getByText("Two"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(api.get).toHaveBeenCalledWith("v2");
  });

  it("a fresh answer is not asked for twice", async () => {
    const client = show();
    fireEvent.focus(screen.getByText("One"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.blur(screen.getByText("One"));
    fireEvent.focus(screen.getByText("One"));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(queryKeys.v2.vaults.detail("v1"))).toBeTruthy();
  });
});
