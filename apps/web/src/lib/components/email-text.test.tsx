// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EmailText } from "./email-text";

const draw = (email: string) =>
  render(
    <p>
      <EmailText email={email} />
    </p>,
  ).container.querySelector("p");

describe("EmailText", () => {
  it("draws the same address, with one break chance after the @", () => {
    const p = draw("lambert-lynch.4@team.studio.example.com");
    expect(p?.textContent).toBe("lambert-lynch.4@team.studio.example.com");
    expect(p?.querySelectorAll("wbr")).toHaveLength(1);
    expect(p?.innerHTML).toBe("lambert-lynch.4@<wbr>team.studio.example.com");
  });

  it("adds no break to a text with no @, or one that starts with it", () => {
    expect(draw("not an address")?.querySelectorAll("wbr")).toHaveLength(0);
    expect(draw("@handle")?.querySelectorAll("wbr")).toHaveLength(0);
  });
});
