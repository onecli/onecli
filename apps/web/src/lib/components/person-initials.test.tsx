// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PersonInitials } from "./person-initials";

describe("a person's initials", () => {
  it("say nothing beside the name they picture", () => {
    const { container } = render(
      <PersonInitials name="Ada Lovelace" email="ada@example.com" />,
    );
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
    expect(container).toHaveTextContent("AL");
  });

  it("are an image by their label, said on hover too, where the row does not name the person", () => {
    render(
      <PersonInitials name="Ada Lovelace" label="Started by: Ada Lovelace" />,
    );
    const picture = screen.getByRole("img", {
      name: "Started by: Ada Lovelace",
    });
    expect(picture).toHaveAttribute("title", "Started by: Ada Lovelace");
    expect(picture).toHaveTextContent("AL");
  });

  it("come from the email when the person has no name", () => {
    render(<PersonInitials name={null} email="dl@example.com" />);
    expect(document.body).toHaveTextContent("DL");
  });
});
