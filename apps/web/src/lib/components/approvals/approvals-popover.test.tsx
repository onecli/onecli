// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "@/lib/api/approvals";
import { ApprovalsPopover } from "./approvals-popover";

/** The inbox: the gateway's held requests, age-sorted, each decided here. */

const mocks = vi.hoisted(() => ({
  gateway: [] as PendingApproval[],
}));

vi.mock("next/navigation", () => ({ usePathname: () => "/w/ws-1/agents" }));
vi.mock("@/hooks/use-org", () => ({
  useOrgMembership: () => ({ data: { isAdmin: true } }),
}));
vi.mock("@/hooks/use-approvals", () => ({
  usePendingApprovals: () => ({ data: mocks.gateway }),
  useDecideApprovals: () => ({ mutate: vi.fn(), isPending: false }),
  useAlwaysAllow: () => ({ mutate: vi.fn(), isPending: false }),
}));

const gatewayApproval = (
  id: string,
  createdAt: string,
  host: string,
): PendingApproval => ({
  id,
  method: "POST",
  url: `https://${host}/send`,
  host,
  path: "/send",
  headers: {},
  summary: { action: `Send via ${host}`, details: [] },
  agent: { id: "ag-1", name: "Donna" },
  createdAt,
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
});

const renderPopover = () => {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <ApprovalsPopover onShowDetails={() => {}} />
    </QueryClientProvider>,
  );
};

describe("ApprovalsPopover", () => {
  it("shows the empty state when nothing pends", () => {
    mocks.gateway = [];
    renderPopover();
    expect(screen.getByText("No pending approvals")).toBeDefined();
    expect(screen.getByText("You're all caught up.")).toBeDefined();
  });

  it("lists gateway requests oldest-first", () => {
    mocks.gateway = [
      gatewayApproval("gw-2", "2026-09-07T10:02:00Z", "b.example.com"),
      gatewayApproval("gw-1", "2026-09-07T10:00:00Z", "a.example.com"),
    ];
    renderPopover();
    expect(screen.queryByText("No pending approvals")).toBeNull();
    const text = document.body.textContent ?? "";
    expect(text.indexOf("Send via a.example.com")).toBeGreaterThan(-1);
    expect(text.indexOf("Send via a.example.com")).toBeLessThan(
      text.indexOf("Send via b.example.com"),
    );
  });
});
