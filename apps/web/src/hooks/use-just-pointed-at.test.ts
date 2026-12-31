// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POINTED_AT_MS, useJustPointedAt } from "./use-just-pointed-at";

describe("a place just pointed at", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

  it("is one until the pointer has not moved for a while", () => {
    const { result } = renderHook(() => useJustPointedAt());
    expect(result.current.pointedAt).toBe(false);

    act(() => result.current.pointerProps.onPointerMove());
    pass(POINTED_AT_MS - 1);
    // Each move starts the wait over.
    act(() => result.current.pointerProps.onPointerMove());
    pass(POINTED_AT_MS - 1);
    expect(result.current.pointedAt).toBe(true);
    pass(1);
    expect(result.current.pointedAt).toBe(false);
  });

  it("is none as soon as the pointer leaves", () => {
    const { result } = renderHook(() => useJustPointedAt());
    act(() => result.current.pointerProps.onPointerDown());
    expect(result.current.pointedAt).toBe(true);
    act(() => result.current.pointerProps.onPointerLeave());
    expect(result.current.pointedAt).toBe(false);
  });
});
