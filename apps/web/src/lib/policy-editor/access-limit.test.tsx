// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Connection } from "@/lib/api";
import { AccessLimitFields } from "./access-limit";

// The build without the editor, in every CI lane: CI's web job sets the
// hosted edition workflow-wide, so the seam is pinned to its stand-in here.
vi.mock(
  "@private/scope-editor",
  () => import("@/private-fallback/scope-editor"),
);

const connection = (provider: string) =>
  ({ id: "c1", provider, metadata: {} }) as unknown as Connection;

/**
 * Without the private editor, a limit-capable connection shows a hint that
 * limits are unavailable here, matching the API's 422. It never shows an
 * editor that would write a limit nothing enforces.
 */
describe("AccessLimitFields without the private editor", () => {
  it("shows the unavailable hint for a limit-capable provider", () => {
    render(
      <AccessLimitFields
        connection={connection("dropbox")}
        policy={null}
        onChange={() => {}}
      />,
    );
    expect(screen.getByText(/Access limits/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows nothing for a provider without limits", () => {
    const { container } = render(
      <AccessLimitFields
        connection={connection("slack")}
        policy={null}
        onChange={() => {}}
      />,
    );
    expect(container.textContent).toBe("");
  });
});
