// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AvailableOnCloudDialog } from "./available-on-cloud-dialog";

afterEach(cleanup);

describe("AvailableOnCloudDialog", () => {
  it("names what was picked, points at the hosted product and links out in a new tab", () => {
    render(
      <AvailableOnCloudDialog
        open
        onOpenChange={() => {}}
        title="Sharing with teammates"
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Sharing with teammates" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Available on OneCLI Cloud.")).toBeInTheDocument();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("Open OneCLI Cloud");
    expect(links[0]).toHaveAttribute("href", "https://app.onecli.sh");
    expect(links[0]).toHaveAttribute("target", "_blank");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("adds no word of a price, a plan or a licence to the title", () => {
    render(
      <AvailableOnCloudDialog open onOpenChange={() => {}} title="A thing" />,
    );
    expect(document.body.textContent).not.toMatch(
      /licen[cs]e|plan|pricing|upgrade|enterprise/i,
    );
  });

  it("renders nothing while closed", () => {
    render(
      <AvailableOnCloudDialog
        open={false}
        onOpenChange={() => {}}
        title="A thing"
      />,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
