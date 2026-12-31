// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PictureWire } from "./picture-wire";

describe("a wire of How it works", () => {
  // The running dot's track slides past the wire's end on every loop.
  // Unclipped, it widened the New agent session dialog and the dialog
  // jumped each time the animation started again. jsdom lays nothing out,
  // so this pins the clip that stops it.
  it("clips its running track sideways, so the dialog keeps its width", () => {
    const { container } = render(
      <PictureWire label="no credentials" run="wire-in" dotClassName="" />,
    );
    const wire = container.firstElementChild;
    expect(wire).toHaveClass("overflow-x-clip");
    expect(wire?.querySelector(".wire-in")).not.toBeNull();
  });
});
