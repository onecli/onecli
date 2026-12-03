// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.fn();
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

const defaultLandingAction = vi.fn();
vi.mock("@/lib/dashboard/default-home", () => ({
  resolveDefaultHome: () => defaultLandingAction(),
}));

const clearHandoff = vi.fn();
const takeParkedHandoff = vi.fn();
vi.mock("@private/post-auth-handoff", () => ({
  takeParkedHandoff: () => takeParkedHandoff(),
}));

import { resolveHomeRedirect } from "./home-redirect";

const response = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

const NEW_ACCOUNT = {
  workspaceId: "ws-1",
  organizationId: "org-1",
  madeOwnOrganization: true,
};

beforeEach(() => {
  apiFetch.mockReset();
  defaultLandingAction
    .mockReset()
    .mockResolvedValue("/w/ws-1/agents/a/connections");
  clearHandoff.mockReset();
  takeParkedHandoff.mockReset().mockReturnValue(null);
  localStorage.clear();
});

describe("the home page's landing for a brand-new account", () => {
  it("never sends a failed session sync to org creation", async () => {
    apiFetch.mockResolvedValue(response(500, {}));
    expect(await resolveHomeRedirect()).toBe("/org");
  });
  it("starts on the first-run steps, without looking up the usual landing", async () => {
    apiFetch.mockResolvedValue(response(200, NEW_ACCOUNT));
    expect(await resolveHomeRedirect()).toBe("/o/org-1/onboarding?vault=ws-1");
    expect(defaultLandingAction).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith("/v1/auth/session");
  });

  it("lands where it always did when the session did not make the organization", async () => {
    apiFetch.mockResolvedValue(
      response(200, { workspaceId: "ws-1", organizationId: "org-1" }),
    );
    expect(await resolveHomeRedirect()).toBe("/w/ws-1/agents/a/connections");
  });

  it("a parked return address still wins", async () => {
    localStorage.setItem("postAuthCallbackUrl", "/connect-agent");
    apiFetch.mockResolvedValue(response(200, NEW_ACCOUNT));
    expect(await resolveHomeRedirect()).toBe("/connect-agent");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it("drops a parked return to another origin", async () => {
    localStorage.setItem("postAuthCallbackUrl", "https://evil.example");
    apiFetch.mockResolvedValue(response(200, NEW_ACCOUNT));
    expect(await resolveHomeRedirect()).toBe("/o/org-1/onboarding?vault=ws-1");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it("a parked join still wins, cleared before its sync", async () => {
    takeParkedHandoff.mockReturnValue({
      sessionUrl: "/v1/auth/session?handoff=join",
      target: "/join?token=t",
      clear: clearHandoff,
    });
    apiFetch.mockImplementation(async () => {
      expect(clearHandoff).toHaveBeenCalled();
      return response(200, NEW_ACCOUNT);
    });
    expect(await resolveHomeRedirect()).toBe("/join?token=t");
    expect(apiFetch).toHaveBeenCalledWith("/v1/auth/session?handoff=join");
    expect(clearHandoff).toHaveBeenCalledTimes(1);
  });

  it.each([401, 409, 429])(
    "a refused session (%i) goes to sign-in, never to the first-run steps",
    async (status) => {
      apiFetch.mockResolvedValue(response(status, NEW_ACCOUNT));
      expect(await resolveHomeRedirect()).toBe("/auth/login");
    },
  );
});
