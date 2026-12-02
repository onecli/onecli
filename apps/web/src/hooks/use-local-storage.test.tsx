// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLocalStorage } from "./use-local-storage";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("useLocalStorage", () => {
  it("reads null at first, and every reader of the key sees a write", () => {
    const one = renderHook(() => useLocalStorage("k"));
    const two = renderHook(() => useLocalStorage("k"));
    expect(one.result.current[0]).toBeNull();
    act(() => one.result.current[1]("on"));
    expect(two.result.current[0]).toBe("on");
    expect(window.localStorage.getItem("k")).toBe("on");
  });

  it("keeps a write for this page when the browser refuses storage", () => {
    const refuse = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    const { result } = renderHook(() => useLocalStorage("refused"));
    expect(result.current[0]).toBeNull();
    act(() => result.current[1]("kept"));
    expect(result.current[0]).toBe("kept");
  });
});
