// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { SEARCH_DELAY_MS, useDebouncedSearch } from "./use-debounced-search";

/**
 * The search field the vault and agent lists share: it reads the search in
 * force, asks once typing rests, asks at once for a cleared field, and
 * follows a search that changes by itself.
 */

const normalize = (text: string) => text.trim().slice(0, 10);

const setup = (initial: string) => {
  const commit = vi.fn();
  const hook = renderHook(
    ({ committed }) => useDebouncedSearch({ committed, normalize, commit }),
    { initialProps: { committed: initial } },
  );
  return { commit, ...hook };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useDebouncedSearch", () => {
  it("starts from the search in force", () => {
    const { result } = setup("acme");
    expect(result.current[0]).toBe("acme");
  });

  it("asks once typing rests, with the last text only", () => {
    const { result, commit } = setup("");
    act(() => result.current[1]("a"));
    act(() => result.current[1]("ab"));
    expect(result.current[0]).toBe("ab");
    act(() => vi.advanceTimersByTime(SEARCH_DELAY_MS - 1));
    expect(commit).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(commit).toHaveBeenCalledExactlyOnceWith("ab");
  });

  it("asks at once when the field is cleared", () => {
    const { result, commit } = setup("acme");
    act(() => result.current[1]("  "));
    act(() => vi.advanceTimersByTime(0));
    expect(commit).toHaveBeenCalledExactlyOnceWith("");
  });

  it("does not ask for the search already in force", () => {
    const { result, commit } = setup("acme");
    act(() => result.current[1]("acme "));
    act(() => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    expect(commit).not.toHaveBeenCalled();
  });

  // A list's other half is opened while a search still waits: the search
  // went along with it, so it is in force when the wait ends.
  it("does not ask again when the search caught up while it waited", () => {
    const { result, rerender, commit } = setup("");
    act(() => result.current[1]("ab"));
    rerender({ committed: "ab" });
    act(() => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    expect(commit).not.toHaveBeenCalled();
  });

  it("asks through the commit in force when the wait ends, not the one from the keypress", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { result, rerender } = renderHook(
      ({ commit }) => useDebouncedSearch({ committed: "", normalize, commit }),
      { initialProps: { commit: first } },
    );
    act(() => result.current[1]("ab"));
    rerender({ commit: second });
    act(() => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith("ab");
  });

  it("keeps the typed text when the search catches up with it", () => {
    const { result, rerender } = setup("");
    act(() => result.current[1]("ab "));
    rerender({ committed: "ab" });
    expect(result.current[0]).toBe("ab ");
  });

  it("follows a search that changes by itself", () => {
    const { result, rerender } = setup("ab");
    rerender({ committed: "other" });
    expect(result.current[0]).toBe("other");
  });

  it("asks nothing after unmount", () => {
    const { result, commit, unmount } = setup("");
    act(() => result.current[1]("ab"));
    unmount();
    vi.advanceTimersByTime(SEARCH_DELAY_MS);
    expect(commit).not.toHaveBeenCalled();
  });
});
