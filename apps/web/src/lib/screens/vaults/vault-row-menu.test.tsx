// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { VaultRowMenu } from "./vault-row-menu";

// A vault's menu holds only the actions it is given. With none there is no
// menu, and "Recently deleted" alone is still a menu: a personal vault keeps
// its deleted items even though it cannot be renamed or deleted.
describe("VaultRowMenu", () => {
  it("is nothing with no action", () => {
    const { container } = render(<VaultRowMenu name="Ops" />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is a menu with Recently deleted as its only item, which opens the dialog from the menu's button", async () => {
    const onRecentlyDeleted = vi.fn();
    render(
      <VaultRowMenu name="Personal" onRecentlyDeleted={onRecentlyDeleted} />,
    );
    const button = screen.getByRole("button", {
      name: "More actions for Personal",
    });
    await userEvent.click(button);
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["Recently deleted"]);
    // A dialog, not a page: the item is no link.
    expect(items[0]).not.toHaveAttribute("href");
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Recently deleted" }),
    );
    // Handed the menu's button, so focus can return to it on close.
    expect(onRecentlyDeleted).toHaveBeenCalledWith(button);
  });
});
