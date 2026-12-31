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

describe("a machine's auth keys table, by each key's end", () => {
  it("says a key with no end stops when unused, and dates one that has an end", () => {
    table(
      [
        anAuthKey({ id: "ak1", name: "No end", expiresAt: null }),
        anAuthKey({
          id: "ak2",
          name: "Old key",
          expiresAt: "2099-01-01T00:00:00.000Z",
        }),
      ],
      false,
    );
    const [, noEnd, withEnd] = screen.getAllByRole("row");
    expect(screen.getByRole("columnheader", { name: "Ends" })).toBeVisible();
    expect(noEnd).toHaveTextContent("After 90 days unused");
    expect(withEnd).not.toHaveTextContent("unused");
    expect(withEnd).toHaveTextContent("2099");
  });

  it("marks a key with no end that went unused too long as expired", () => {
    table(
      [
        anAuthKey({
          id: "ak1",
          name: "Idle key",
          expiresAt: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          lastUsedAt: "2026-08-01T00:00:00.000Z",
        }),
      ],
      false,
    );
    const [, idle] = screen.getAllByRole("row");
    expect(idle).toHaveTextContent("Expired");
    expect(idle).not.toHaveTextContent("After 90 days unused");
  });
});
