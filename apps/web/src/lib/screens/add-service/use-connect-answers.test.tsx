// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useConnectAnswers } from "./use-connect-answers";

const connected = () =>
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "gmail" },
      }),
    );
  });

const page = (open: boolean) => {
  const signedIn = vi.fn();
  const { rerender } = renderHook(
    (props: { open: boolean }) => useConnectAnswers(props.open, signedIn),
    { initialProps: { open } },
  );
  return { signedIn, set: (next: boolean) => rerender({ open: next }) };
};

describe("the answers of the window an add dialog opened", () => {
  // The dialog is on every page with an Add button. Reconnect, on the same
  // page, reads the service for its own window: both would read it twice.
  it("are not heard before the dialog was ever open", () => {
    const { signedIn } = page(false);
    connected();
    expect(signedIn).not.toHaveBeenCalled();
  });

  it("are all heard once it was, after it closed too", () => {
    const { signedIn, set } = page(false);
    set(true);
    connected();
    expect(signedIn).toHaveBeenCalledTimes(1);
    set(false);
    connected();
    expect(signedIn).toHaveBeenCalledTimes(2);
  });

  it("are heard by a dialog a link opened with the page", () => {
    const { signedIn } = page(true);
    connected();
    expect(signedIn).toHaveBeenCalledTimes(1);
  });
});
