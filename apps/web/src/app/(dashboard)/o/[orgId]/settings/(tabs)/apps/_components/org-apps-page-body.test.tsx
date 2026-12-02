// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrgAppsScreenProps } from "@/lib/screens/org-apps/org-apps-screen";

const seen = vi.hoisted(() => {
  const props: OrgAppsScreenProps[] = [];
  return { props };
});
vi.mock("@/lib/screens/org-apps/org-apps-screen", () => ({
  OrgAppsScreen: (props: OrgAppsScreenProps) => {
    seen.props.push(props);
    return <p>the apps</p>;
  },
}));

const { OrgAppsPageBody } = await import("./org-apps-page-body");

afterEach(() => {
  seen.props.length = 0;
});

describe("the apps page", () => {
  // The Settings tabs name the page: no trail of its own.
  it("is the apps alone, under the tabs", () => {
    render(<OrgAppsPageBody orgId="o1" />);
    expect(screen.getByText("the apps")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
  });

  it("hands the screen the organization of the URL", () => {
    render(<OrgAppsPageBody orgId="o2" />);
    expect(seen.props.at(-1)).toEqual({ orgId: "o2" });
  });
});
