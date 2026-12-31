// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SourcePickMark } from "./source-pick-mark";

describe("a source's pick mark", () => {
  it("draws the provider's mark", () => {
    const { container } = render(<SourcePickMark provider="onepassword" />);
    expect(container.querySelector(".lucide-key-round")).toBeNull();
    expect(container.firstElementChild).not.toBeNull();
  });

  it("draws a key for a provider this build has no mark for", () => {
    const { container } = render(<SourcePickMark provider="keeper" />);
    expect(container.querySelector(".lucide-key-round")).not.toBeNull();
  });
});
