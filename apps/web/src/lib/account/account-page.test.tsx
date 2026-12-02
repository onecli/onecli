import { describe, expect, it, vi } from "vitest";

/**
 * Every `/account` address: the person's profile as a page, for everyone,
 * with an organization or without one. No modal to forward into, and no
 * server read: the dashboard layout signs a signed-out visitor out.
 */

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("./account-profile-page", () => ({
  AccountProfilePage: () => null,
}));

const { default: AccountPage } = await import("./account-page");
const { AccountProfilePage } = await import("./account-profile-page");

describe("AccountPage", () => {
  it("renders the profile as a page, with nothing to wait for", () => {
    const page = AccountPage();
    expect(page.type).toBe(AccountProfilePage);
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("is every page under /account", async () => {
    for (const route of [
      "@/app/(dashboard)/account/page",
      "@/app/(dashboard)/account/preferences/page",
    ]) {
      expect((await import(route)).default, route).toBe(AccountPage);
    }
  });

  it("sends the old audit log address to the account", async () => {
    const { default: AuditLogs } =
      await import("@/app/(dashboard)/account/audit-logs/page");
    expect(() => AuditLogs()).toThrow("NEXT_REDIRECT:/account");
  });
});
