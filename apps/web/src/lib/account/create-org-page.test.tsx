// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

// ── /account/new-org at the org cap, open-source build ─────────────────────
//
// Pinned to the real stand-in: the hosted product's card, never a redirect. The other
// arm (redirect home) is in src/private/create-org-cap.test.tsx.

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock(
  "@private/sharing-server",
  () => import("@/private-fallback/sharing-server"),
);
vi.mock("@/lib/auth/server", () => ({
  getServerSession: async () => ({ id: "u1" }),
}));
vi.mock("@onecli/api/services/organization-lifecycle", () => ({
  canCreateOrganization: async () => false,
}));
vi.mock("./_components/create-org-form", () => ({
  CreateOrgForm: () => <div data-testid="create-org-form" />,
}));

import CreateOrgPage from "./create-org-page";

afterEach(cleanup);

describe("CreateOrgPage at the cap, open-source build", () => {
  it("points at the hosted product, with one link and no form", async () => {
    render(await CreateOrgPage());
    expect(screen.getByText("Available on OneCLI Cloud")).toBeInTheDocument();
    expect(screen.getByText(/more than one organization/)).toBeInTheDocument();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://onecli.sh/pricing");
    expect(document.body.textContent).not.toMatch(/licen[cs]e|plan|unlock/i);
    expect(screen.queryByTestId("create-org-form")).toBeNull();
  });
});
