// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEYS_LINE } from "@/lib/screens/keys/keys-screen-words";
import { ORG_APPS_LINE } from "@/lib/screens/org-apps/org-app-words";
import { orgLogoPresent } from "@private/org-logo";
import { orgGeneralLine } from "@/lib/screens/org-general/org-general-words";
import { RULES_LINE } from "@/lib/screens/org-rules/rule-words";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}));

const { routeSkeleton } = await import("./route-skeleton");

afterEach(cleanup);

/**
 * A Settings tab opens on its own line, in its own words, and its main
 * button's room, not on a grey heading: the line is where the tab's body
 * starts, so a line of a different height moves all under it.
 */
describe("a Settings tab's skeleton", () => {
  it.each([
    ["general", orgGeneralLine(orgLogoPresent, true), null],
    ["apps", ORG_APPS_LINE, null],
    ["rules", RULES_LINE, null],
    ["api-keys", KEYS_LINE, "New key"],
  ])("%s draws its own line and action", (tab, line, action) => {
    const { container } = render(<>{routeSkeleton(`/o/o1/settings/${tab}`)}</>);
    expect(container.textContent).toContain(line);
    // The line's own action: the line's row holds it.
    const button = container.querySelector(
      ".items-start > div > [data-button-skeleton]",
    );
    expect(button?.textContent ?? null).toBe(action);
  });
});
