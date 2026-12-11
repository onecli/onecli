// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { openConnectPopup } from "./connect-popup";

const opened = () => {
  const [url, name] = vi.mocked(window.open).mock.calls[0] ?? [];
  return {
    params: new URL(String(url), "http://localhost").searchParams,
    name,
  };
};

describe("openConnectPopup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names the vault as vaultId, and no session", () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    openConnectPopup("gmail", { vaultId: "v1" });
    const { params, name } = opened();
    expect(params.get("vaultId")).toBe("v1");
    expect(params.has("session_id")).toBe(false);
    expect(params.has("session_name")).toBe(false);
    expect(name).toBe("connect-gmail-new");
  });

  it("gives only the GitHub App its desktop-sized window", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const features = () => String(open.mock.lastCall?.[2]);
    openConnectPopup("github-app");
    expect(features()).toContain("width=1024");
    expect(features()).toContain("height=820");
    // The OAuth GitHub app's consent page fits the default window.
    openConnectPopup("github");
    expect(features()).toContain("width=520");
    expect(features()).toContain("height=700");
  });
});
