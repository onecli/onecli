// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V2ApiError, v2Refusal } from "@/lib/api/v2-client";
import { useWrongCodeLock } from "./use-wrong-code-lock";

/** A 429 as the API sends it, read by the client's own reader. */
const tooMany = (retryAfter?: string) =>
  v2Refusal(
    new Response(
      JSON.stringify({
        error: {
          code: "rate_limited",
          message: "Too many wrong codes.",
          details: [],
          requestId: "req-1",
        },
      }),
      {
        status: 429,
        headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      },
    ),
  );

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: null,
  });

const pass = (seconds: number) =>
  act(() => {
    vi.advanceTimersByTime(seconds * 1000);
  });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the lock after too many wrong codes", () => {
  it("starts open", () => {
    const { result } = renderHook(() => useWrongCodeLock());
    expect(result.current.locked).toBe(false);
  });

  // 120 seconds, not the default 900: the wait is the API's own.
  it("locks for the wait the API's Retry-After names, then lifts by itself", async () => {
    const error = await tooMany("120");
    expect(error.retryAfterSeconds).toBe(120);
    const { result } = renderHook(() => useWrongCodeLock());
    act(() => result.current.lockFrom(error));
    expect(result.current.locked).toBe(true);
    pass(119);
    expect(result.current.locked).toBe(true);
    pass(1);
    expect(result.current.locked).toBe(false);
  });

  it.each([[undefined], ["0"], ["soon"]])(
    "waits 15 minutes when the API names no wait it can read (%s)",
    async (header) => {
      const error = await tooMany(header);
      expect(error.retryAfterSeconds).toBeNull();
      const { result } = renderHook(() => useWrongCodeLock());
      act(() => result.current.lockFrom(error));
      pass(15 * 60 - 1);
      expect(result.current.locked).toBe(true);
      pass(1);
      expect(result.current.locked).toBe(false);
    },
  );

  it("leaves the form as it is for any other refusal", () => {
    const { result } = renderHook(() => useWrongCodeLock());
    for (const status of [400, 404, 409, 500])
      act(() => result.current.lockFrom(refusal(status)));
    act(() => result.current.lockFrom(new Error("offline")));
    expect(result.current.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a second 429 starts the wait again from then", async () => {
    const error = await tooMany("60");
    const { result } = renderHook(() => useWrongCodeLock());
    act(() => result.current.lockFrom(error));
    pass(50);
    act(() => result.current.lockFrom(error));
    pass(50);
    // 100 seconds after the first, 50 after the second.
    expect(result.current.locked).toBe(true);
    pass(10);
    expect(result.current.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops its wait when the form goes away", async () => {
    const error = await tooMany("60");
    const { result, unmount } = renderHook(() => useWrongCodeLock());
    act(() => result.current.lockFrom(error));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
