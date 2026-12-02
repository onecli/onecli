import { describe, expect, it, vi } from "vitest";

// ── /join without the members piece ────────────────────────────────────────
//
// Pinned to the real stand-in: a build that has no join links answers not
// found, whatever the address holds, and resolves no token. The join flow
// itself is in src/private/team/join-page.onprem.test.tsx.

vi.mock(
  "@private/sharing-server",
  () => import("@/private-fallback/sharing-server"),
);
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

import Page from "./page";

describe("/join wrapper, open-source build", () => {
  it("answers not found, with or without a token", async () => {
    await expect(
      Page({ searchParams: Promise.resolve({ token: "tok-1" }) }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      "NEXT_NOT_FOUND",
    );
  });
});
