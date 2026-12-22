// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { MachineTile } from "./machine-tile";

describe("a machine's tile", () => {
  it("says nothing beside the machine's name", () => {
    const { container } = render(<MachineTile id="mch1" />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
  });

  it("is an image by its label, said on hover in the app's tooltip, where the row does not name the machine", async () => {
    render(<MachineTile id="mch1" label="Started by: ci-runner" />);
    const picture = screen.getByRole("img", { name: "Started by: ci-runner" });
    expect(picture).not.toHaveAttribute("title");
    await userEvent.hover(picture);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Started by: ci-runner",
    );
  });
});
