// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetStored, useLocalStorage } from "./use-local-storage";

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

  it("forgets a key given null, and every reader sees it", () => {
    const one = renderHook(() => useLocalStorage("k"));
    const two = renderHook(() => useLocalStorage("k"));
    act(() => one.result.current[1]("on"));
    act(() => one.result.current[1](null));
    expect(two.result.current[0]).toBeNull();
    expect(window.localStorage.getItem("k")).toBeNull();
  });

  it("forgetStored forgets a key only when it holds that value", () => {
    const { result } = renderHook(() => useLocalStorage("k"));
    act(() => result.current[1]("v1"));
    act(() => forgetStored("k", "v2"));
    expect(result.current[0]).toBe("v1");
    act(() => forgetStored("k", "v1"));
    expect(result.current[0]).toBeNull();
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

  // A full storage: reads work, writes throw. The write must still count.
  it("keeps a write for this page when storage reads but is full", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("storage is full");
    });
    const { result } = renderHook(() => useLocalStorage("full"));
    expect(result.current[0]).toBeNull();
    act(() => result.current[1]("kept"));
    expect(result.current[0]).toBe("kept");
    // Once the browser takes writes again, storage is the answer.
    vi.restoreAllMocks();
    act(() => result.current[1]("stored"));
    expect(result.current[0]).toBe("stored");
    expect(window.localStorage.getItem("full")).toBe("stored");
  });

  // Another tab freed space and wrote: its value is newer than ours.
  it("takes another tab's write over the one it kept", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("storage is full");
    });
    const { result } = renderHook(() => useLocalStorage("tabs"));
    act(() => result.current[1]("this tab"));
    expect(result.current[0]).toBe("this tab");
    vi.restoreAllMocks();
    window.localStorage.setItem("tabs", "other tab");
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: "tabs", newValue: "other tab" }),
      );
    });
    expect(result.current[0]).toBe("other tab");
  });
});
