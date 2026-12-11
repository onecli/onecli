// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MachineTile } from "./machine-tile";

describe("a machine's tile", () => {
  it("says nothing beside the machine's name", () => {
    const { container } = render(<MachineTile id="mch1" />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
  });

  it("is an image by its label, said on hover too, where the row does not name the machine", () => {
    render(<MachineTile id="mch1" label="Started by: ci-runner" />);
    expect(
      screen.getByRole("img", { name: "Started by: ci-runner" }),
    ).toHaveAttribute("title", "Started by: ci-runner");
  });
});
