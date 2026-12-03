// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dashboard/old-workspace-link", () => ({
  OldWorkspaceLink: () => <p>old link</p>,
}));

const { default: OldWorkspacePage } = await import("./page");
const { default: DeepPage } = await import("./[...rest]/page");

describe("the old workspace address page", () => {
  it("hands every old /w/ address to the lookup, and nothing else", () => {
    const { container } = render(<OldWorkspacePage />);
    expect(container.textContent).toBe("old link");
  });
});

describe("the old workspace address pages", () => {
  it("are one page, at the root and below it", () => {
    expect(OldWorkspacePage).toBe(DeepPage);
  });
});
