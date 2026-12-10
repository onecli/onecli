// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  GITHUB_AUTHORIZED_APPS_URL,
  githubOrgAdminMessage,
} from "@onecli/api/lib/github-org-access";
import { GitHubOrgAccessDialog } from "./github-org-access-dialog";

/**
 * The steps for a GitHub organization that refused the vault's GitHub
 * connection. The organization's name comes from a link.
 */
describe("GitHubOrgAccessDialog", () => {
  it("draws nothing while no organization is named", () => {
    render(<GitHubOrgAccessDialog org={null} onClose={() => undefined} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the organization and gives both reasons their own steps and links", () => {
    render(<GitHubOrgAccessDialog org="acme" onClose={() => undefined} />);
    const dialog = within(
      screen.getByRole("dialog", {
        name: "GitHub: acme has not let OneCLI in",
      }),
    );
    expect(
      dialog.getByRole("heading", { name: "If acme must approve apps" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("heading", { name: "If acme uses single sign-on" }),
    ).toBeInTheDocument();
    const apps = dialog.getByRole("link", { name: "Open authorized apps" });
    expect(apps).toHaveAttribute("href", GITHUB_AUTHORIZED_APPS_URL);
    expect(apps).toHaveAttribute("target", "_blank");
    expect(
      dialog.getByRole("link", { name: "Sign in to acme" }),
    ).toHaveAttribute("href", expect.stringContaining("/orgs/acme/"));
  });

  it("copies the message for an owner, and says so", async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, "writeText");
    render(<GitHubOrgAccessDialog org="acme" onClose={() => undefined} />);
    await user.click(
      screen.getByRole("button", { name: "Copy the message for an owner" }),
    );
    expect(write).toHaveBeenCalledWith(githubOrgAdminMessage("acme"));
    expect(
      await screen.findByRole("button", { name: "Message copied" }),
    ).toBeInTheDocument();
  });

  it("Done closes it", async () => {
    const onClose = vi.fn();
    render(<GitHubOrgAccessDialog org="acme" onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
