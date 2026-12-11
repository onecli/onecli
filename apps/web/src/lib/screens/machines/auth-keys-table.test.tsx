// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AuthKeysTable } from "./auth-keys-table";
import { anAuthKey } from "./machine-fixtures";

const NOW = Date.parse("2026-12-01T10:00:00.000Z");

/** A table's columns: each one's name (the one only a screen reader hears
 *  included) and its width and the widths it shows from. */
const columnsIn = (root: HTMLElement) =>
  Array.from(root.querySelectorAll("th"), (head) => [
    head.textContent,
    head.className,
  ]);

const table = (
  authKeys: React.ComponentProps<typeof AuthKeysTable>["authKeys"],
  canRevoke: boolean,
) =>
  render(
    <AuthKeysTable
      authKeys={authKeys}
      canRevoke={canRevoke}
      now={NOW}
      onRevoke={vi.fn()}
    />,
  );

describe("a machine's auth keys table while its first page loads", () => {
  it("says so once, and draws no row a screen reader would read", () => {
    const { container } = table(undefined, true);
    expect(screen.getByText("Loading auth keys")).toBeInTheDocument();
    expect(container.firstElementChild).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("table")).toBeNull();
  });

  // The table draws its skeleton until its rows come, as the machine's
  // loading screen does: the rows land under the same columns.
  it.each([true, false])(
    "has the loaded table's columns (Revoke: %s)",
    (canRevoke) => {
      const loading = table(undefined, canRevoke);
      const whileLoading = columnsIn(loading.container);
      loading.unmount();
      const loaded = table([anAuthKey()], canRevoke);

      expect(whileLoading).toEqual(columnsIn(loaded.container));
      expect(
        screen.queryByRole("columnheader", { name: "Actions" }) !== null,
      ).toBe(canRevoke);
    },
  );
});
