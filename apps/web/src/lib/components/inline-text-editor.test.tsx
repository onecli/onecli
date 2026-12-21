// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { InlineTextEditor } from "./inline-text-editor";

afterEach(cleanup);

const Named = ({
  save = async () => undefined,
}: {
  save?: (next: string) => Promise<unknown>;
}) => {
  const [name, setName] = useState("ci-runner");
  return (
    <InlineTextEditor
      value={name}
      canEdit
      editLabel={`Rename ${name}`}
      fieldLabel="Machine name"
      saveLabel="Save name"
      maxLength={60}
      problemOf={() => null}
      onSave={async (next) => {
        await save(next);
        setName(next);
      }}
      pending={false}
      problem={null}
      onReset={() => undefined}
    >
      <h1>{name}</h1>
    </InlineTextEditor>
  );
};

describe("InlineTextEditor", () => {
  it("gives the keyboard back to the pencil when Escape closes the field", async () => {
    render(<Named />);
    await userEvent.click(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    );
    expect(screen.getByRole("textbox", { name: "Machine name" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    expect(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    ).toHaveFocus();
  });

  it("gives the keyboard back to the pencil after a save", async () => {
    render(<Named />);
    await userEvent.click(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    );

    await userEvent.type(
      screen.getByRole("textbox", { name: "Machine name" }),
      "-2{Enter}",
    );

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Rename ci-runner-2" }),
      ).toHaveFocus(),
    );
  });

  it("gives the keyboard back to the pencil from Cancel", async () => {
    render(<Named />);
    await userEvent.click(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    );

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    ).toHaveFocus();
  });

  it("leaves the keyboard where the person took it while the save was on its way", async () => {
    let land = () => undefined as void;
    const save = () =>
      new Promise<void>((resolve) => {
        land = resolve;
      });
    render(
      <>
        <Named save={save} />
        <button type="button">Elsewhere</button>
      </>,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Rename ci-runner" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Machine name" }),
      "-2{Enter}",
    );
    await userEvent.click(screen.getByRole("button", { name: "Elsewhere" }));

    await act(async () => land());

    expect(
      await screen.findByRole("button", { name: "Rename ci-runner-2" }),
    ).not.toHaveFocus();
    expect(screen.getByRole("button", { name: "Elsewhere" })).toHaveFocus();
  });
});
