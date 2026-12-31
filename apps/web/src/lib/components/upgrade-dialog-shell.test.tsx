// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { UpgradeDialogShell } from "./upgrade-dialog-shell";

const Page = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button">Before</button>
      <button type="button" onClick={() => setOpen(true)}>
        Locked
      </button>
      <UpgradeDialogShell
        open={open}
        onOpenChange={setOpen}
        icon={null}
        title="Approvals"
        description="A paid feature."
        footer={null}
      />
    </>
  );
};

it("gives the keyboard back to the control that opened it", async () => {
  render(<Page />);
  const locked = screen.getByRole("button", { name: "Locked" });
  locked.focus();
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(locked).toHaveFocus();
});
