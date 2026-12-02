// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

// ── The domain sign-in page without the domain sign-in piece ───────────────
//
// A build without it has nothing to look up, so the page sends the visitor
// to the regular login instead of a form whose lookup can only fail. Pinned
// to the real stand-in. The form arm is in the private folder.

// Throwing redirect mock: a fall-through mock hides bugs (house pattern).
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock("@private/sign-in", () => import("@/private-fallback/sign-in"));

import Page from "./page";

describe("domain sign-in page, open-source build", () => {
  it("redirects to the regular login", () => {
    expect(() => Page()).toThrow("NEXT_REDIRECT:/auth/login");
  });
});
