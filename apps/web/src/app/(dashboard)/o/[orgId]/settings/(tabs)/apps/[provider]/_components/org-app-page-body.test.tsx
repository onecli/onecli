// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrgAppScreenProps } from "@/lib/screens/org-apps/org-app-screen";

vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "https://api.example.test",
}));

const seen = vi.hoisted(() => {
  const props: OrgAppScreenProps[] = [];
  return { props };
});
vi.mock("@/lib/screens/org-apps/org-app-screen", () => ({
  OrgAppScreen: (props: OrgAppScreenProps) => {
    seen.props.push(props);
    return <p>the app</p>;
  },
}));

const { OrgAppPageBody } = await import("./org-app-page-body");

afterEach(() => {
  seen.props.length = 0;
});

describe("an app's page", () => {
  it("hands the screen the organization and the app of the URL", () => {
    render(<OrgAppPageBody orgId="o1" provider="github" />);
    expect(screen.getByText("the app")).toBeInTheDocument();
    expect(seen.props.at(-1)?.orgId).toBe("o1");
    expect(seen.props.at(-1)?.provider).toBe("github");
  });

  // The callback URL is built on it: it has to be where the API answers.
  it("hands the screen the API's own origin", () => {
    render(<OrgAppPageBody orgId="o1" provider="github" />);
    expect(seen.props.at(-1)?.apiOrigin).toBe("https://api.example.test");
  });
});
