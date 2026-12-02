// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VaultPeople } from "@/private-fallback/vault-people";

describe("a vault's People tab, in a build without the private folder", () => {
  it("says only you can use it, and points at the hosted product", () => {
    render(<VaultPeople vaultId="v1" />);
    expect(screen.getByText("Only you")).toBeInTheDocument();
    expect(screen.getByText("Available on OneCLI Cloud")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /See OneCLI Cloud/ }),
    ).toHaveAttribute("href", "https://onecli.sh/pricing");
  });
});
