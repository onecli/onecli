// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@onecli/ui/components/tooltip";
import { ApprovalActions } from "./approval-actions";

const decide = vi.fn();
const always = vi.fn();
vi.mock("@/hooks/use-approvals", () => ({
  useDecideApprovals: () => ({
    mutate: decide,
    isPending: false,
    variables: undefined,
  }),
  useAlwaysAllow: () => ({ mutate: always, isPending: false }),
}));
let isAdmin = true;
vi.mock("@/hooks/use-org", () => ({
  useOrgMembership: () => ({ data: { isAdmin } }),
}));

// Held by the agent's Attio grant asking for `update_record`: the permission
// an Always allow click flips.
const tool = { connectionId: "attio-conn", toolId: "update_record" };
const update = {
  id: "ap-1",
  method: "PATCH",
  path: "/v2/objects/companies",
  grantTool: tool,
};
const other = {
  id: "ap-2",
  method: "PATCH",
  path: "/v2/objects/companies",
  grantTool: tool,
};

const renderActions = (props: Parameters<typeof ApprovalActions>[0]) =>
  render(
    <TooltipProvider>
      <ApprovalActions {...props} />
    </TooltipProvider>,
  );

const labels = () =>
  screen.getAllByRole("button").map((b) => b.textContent?.trim());

describe("ApprovalActions: Allow once, Always allow, Deny", () => {
  beforeEach(() => {
    decide.mockReset();
    always.mockReset();
    isAdmin = true;
  });

  it("shows exactly the three buttons", () => {
    renderActions({ approvals: [update] });
    expect(labels()).toEqual(["Deny", "Allow once", "Always allow"]);
  });

  it("each covers every id on the card", async () => {
    renderActions({ approvals: [update, other] });
    await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(decide).toHaveBeenCalledWith({
      ids: ["ap-1", "ap-2"],
      decision: "approve",
    });
    await userEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(decide).toHaveBeenCalledWith({
      ids: ["ap-1", "ap-2"],
      decision: "deny",
    });
    await userEvent.click(screen.getByRole("button", { name: "Always allow" }));
    expect(always).toHaveBeenCalledWith(
      { ids: ["ap-1", "ap-2"] },
      expect.anything(),
    );
  });

  it("hides Always allow for what reaches someone (a send, a share); a delete is offered", () => {
    for (const a of [
      { ...update, method: "POST", path: "/gmail/v1/users/me/messages/send" },
      { ...update, method: "POST", path: "/drive/v3/files/x/permissions" },
      {
        ...update,
        method: "POST",
        path: "/v1/x",
        summary: { action: "Send contract", details: [] },
      },
    ]) {
      const { unmount } = renderActions({ approvals: [update, a] });
      expect(labels()).toEqual(["Deny", "Allow once"]);
      unmount();
    }
    renderActions({ approvals: [update, { ...update, method: "DELETE" }] });
    expect(labels()).toEqual(["Deny", "Allow once", "Always allow"]);
  });

  it("hides Always allow when a request names no permission to flip", () => {
    // Held by a grant's catch-all, a custom rule or the Default Rule: the
    // gateway names no grant tool, so the click would change nothing the
    // Manage permissions dialog shows. Only Allow once, then.
    for (const a of [
      { ...update, grantTool: null },
      { ...update, grantTool: undefined },
    ]) {
      const { unmount } = renderActions({ approvals: [a] });
      expect(labels()).toEqual(["Deny", "Allow once"]);
      unmount();
    }
    renderActions({ approvals: [update, { ...other, grantTool: null }] });
    expect(labels()).toEqual(["Deny", "Allow once"]);
  });

  it("hides Always allow when the reviewer cannot write policy", () => {
    isAdmin = false;
    renderActions({ approvals: [update] });
    expect(labels()).toEqual(["Deny", "Allow once"]);
  });

  it("a held approve offers only Deny", () => {
    renderActions({ approvals: [update], approveHeld: true });
    expect(
      (screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});
