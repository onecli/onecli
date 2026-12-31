// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useReadFirst } from "./use-read-first";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the second before a card can be answered", () => {
  it("is not read at first, and is after a second", () => {
    const { result } = renderHook(() => useReadFirst("a"));
    expect(result.current).toBe(false);
    act(() => void vi.advanceTimersByTime(999));
    expect(result.current).toBe(false);
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
  });

  it("starts again for another card, at once", () => {
    const { result, rerender } = renderHook(({ id }) => useReadFirst(id), {
      initialProps: { id: "a" },
    });
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current).toBe(true);
    rerender({ id: "b" });
    expect(result.current).toBe(false);
    act(() => void vi.advanceTimersByTime(1000));
    expect(result.current).toBe(true);
  });
});
