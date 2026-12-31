// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaveForApp } from "./leave-for-app";

// jsdom's own `assign` only logs "not implemented": swap the object for a spy.
const assign = vi.fn();
const realLocation = window.location;

beforeEach(() => {
  assign.mockReset();
  Object.defineProperty(window, "location", {
    value: { ...realLocation, assign },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", {
    value: realLocation,
    writable: true,
    configurable: true,
  });
});

describe("leaving for a chat app's address", () => {
  it.each([
    "https://chatgpt.com/connector/oauth/abc?code=c1&state=s1",
    "http://127.0.0.1:33418/callback?code=c1",
  ])("goes to %s with a full move", (address) => {
    leaveForApp(address);
    expect(assign).toHaveBeenCalledExactlyOnceWith(address);
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://app.example/1",
    "vbscript:msgbox(1)",
    // An app's own scheme: the API takes none, so none is followed.
    "vscode://vscode.github-authentication/did-authenticate?code=c1",
    "not an address",
    "",
  ])("never follows %s", (address) => {
    expect(() => leaveForApp(address)).toThrow();
    expect(assign).not.toHaveBeenCalled();
  });
});
