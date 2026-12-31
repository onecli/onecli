// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { NameForm, type NameFormProps } from "./name-form";

const form = (props: Partial<NameFormProps>) => (
  <Dialog open>
    <DialogContent aria-describedby={undefined}>
      <DialogTitle>New thing</DialogTitle>
      <NameForm
        nameProblem={() => null}
        submitLabel="Create"
        pendingLabel="Creating…"
        pending={false}
        problem={null}
        onSubmit={vi.fn()}
        onEdit={vi.fn()}
        onCancel={vi.fn()}
        {...props}
      />
    </DialogContent>
  </Dialog>
);

describe("NameForm with a suggested name", () => {
  it("takes a later suggestion while the field still holds the first, selected", () => {
    const { rerender } = render(
      form({ initialName: "Engineering", suggested: true }),
    );
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Name",
    });
    expect(field).toHaveValue("Engineering");

    // The names it is picked from arrive: the suggestion moves on.
    rerender(form({ initialName: "Engineering 2", suggested: true }));
    expect(field).toHaveValue("Engineering 2");
    expect(field).toHaveFocus();
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe("Engineering 2".length);
  });

  it("keeps a name the person typed when the suggestion changes", async () => {
    const { rerender } = render(
      form({ initialName: "Engineering", suggested: true }),
    );
    const field = screen.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "Ops");

    rerender(form({ initialName: "Engineering 2", suggested: true }));
    expect(field).toHaveValue("Ops");
  });

  it("never replaces a rename's starting name", () => {
    const { rerender } = render(form({ initialName: "Staging" }));
    rerender(form({ initialName: "Staging 2" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(
      "Staging",
    );
  });
});
