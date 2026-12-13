// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { guideHref, SetupGuideLink } from "./setup-guide-link";

describe("SetupGuideLink", () => {
  it("links the guide in a new tab with the shared wording", () => {
    render(
      <SetupGuideLink
        appName="Navan"
        url="https://onecli.sh/docs/integrations/navan"
      />,
    );
    const link = screen.getByRole("link", {
      name: /Follow the Navan setup guide/,
    });
    expect(link.getAttribute("href")).toBe(
      guideHref("https://onecli.sh/docs/integrations/navan"),
    );
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("renders nothing without a url", () => {
    const { container } = render(<SetupGuideLink appName="Navan" />);
    expect(container.innerHTML).toBe("");
  });
});

describe("guideHref", () => {
  const url = "https://onecli.sh/docs/integrations/linear";

  it("keeps the page top where guides open at the top", () => {
    expect(guideHref(url, false)).toBe(url);
  });

  it("jumps to the self-hosted section where the build says so", () => {
    expect(guideHref(url, true)).toBe(`${url}#self-hosted`);
  });

  it("keeps an explicit anchor", () => {
    expect(guideHref(`${url}#scopes`, true)).toBe(`${url}#scopes`);
  });
});
