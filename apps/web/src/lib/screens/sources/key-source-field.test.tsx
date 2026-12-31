// @vitest-environment jsdom
import { useState } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  EntriesQuery,
  KeySource,
  SourceEntry,
  VaultSource,
} from "@/lib/api/v2-sources";
import type { Vault } from "@/lib/api/v2-vaults";

// A key's value field with its secret manager button: the button's
// states, each provider's picker, the picked row and its Check.

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
  entries:
    vi.fn<(id: string, query?: EntriesQuery) => Promise<V2Page<SourceEntry>>>(),
  check: vi.fn<(id: string, ref: string) => Promise<{ found: true }>>(),
}));
vi.mock("@/lib/api/v2-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-sources")>()),
  ...api,
}));
const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const { KeySourceField } = await import("./key-source-field");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const source = (provider: string): VaultSource => ({
  id: `src-${provider}`,
  provider,
  name: null,
  status: "paired",
  capabilities: { browse: true, search: false },
  usedBy: 0,
  sessionsCanList: false,
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
});

const page = <T,>(data: T[]): V2Page<T> => ({ data, nextCursor: null });

const entry = (
  kind: SourceEntry["kind"],
  id: string,
  name: string,
  detail: string | null = null,
  ref: string | null = null,
): SourceEntry => ({ id, kind, name, detail, ref });

const picked = vi.fn<(next: KeySource | null) => void>();
/** The key form the field sits in: a dialog's own submit never reaches it. */
const outerSubmit = vi.fn();

/** The field as a form holds it: the pick is the form's state. */
const Field = ({ start = null }: { start?: KeySource | null }) => {
  const [value, setValue] = useState<KeySource | null>(start);
  return (
    <KeySourceField
      vaultId="v1"
      picked={value}
      onPickedChange={(next) => {
        picked(next);
        setValue(next);
      }}
    >
      <input aria-label="API key or secret" />
    </KeySourceField>
  );
};

const show = (
  sources: VaultSource[],
  {
    canManage = true,
    start = null,
  }: { canManage?: boolean; start?: KeySource | null } = {},
) => {
  vaultsApi.get.mockResolvedValue(aVault({ id: "v1", canManage }));
  api.list.mockResolvedValue(page(sources));
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          outerSubmit();
        }}
      >
        <Field start={start} />
      </form>
    </QueryClientProvider>,
  );
  return user;
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vaultsApi.get.mockReset();
  picked.mockReset();
  outerSubmit.mockReset();
});

describe("the source button", () => {
  it("is not there with nothing connected", async () => {
    show([]);
    await waitFor(() => expect(api.list).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: /Use a value from/ }),
    ).toBeNull();
  });

  it("is not there, and nothing is read, for a person who cannot manage the vault", async () => {
    show([source("onepassword")], { canManage: false });
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalled());
    expect(api.list).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: /Use a value from/ }),
    ).toBeNull();
  });

  it("with one connected: its own button opens its picker at once", async () => {
    api.entries.mockResolvedValue(page([]));
    const user = show([source("onepassword")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from 1Password" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Use a 1Password field" }),
    ).toBeInTheDocument();
  });

  it("with two connected: a menu names both, and each opens its own picker", async () => {
    const user = show([source("onepassword"), source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", {
        name: "Use a value from 1Password or Bitwarden",
      }),
    );
    expect(
      (await screen.findAllByRole("menuitem")).map((item) => item.textContent),
    ).toEqual(["1Password", "Bitwarden"]);
    await user.click(screen.getByRole("menuitem", { name: "Bitwarden" }));
    expect(
      await screen.findByRole("dialog", { name: "Use a Bitwarden secret" }),
    ).toBeInTheDocument();
  });
});

describe("the 1Password picker", () => {
  it("drills vault, item, field, searches on the server, and picks ids with names", async () => {
    api.entries.mockImplementation(async (_id, query) => {
      if (!query?.parent) return page([entry("folder", "vlt", "Engineering")]);
      if (query.parent === "vlt") {
        return page(
          query.search === "open"
            ? [entry("item", "vlt/itm", "OpenAI", "ApiCredentials")]
            : [
                entry("item", "vlt/itm", "OpenAI", "ApiCredentials"),
                entry("item", "vlt/x", "Stripe", "Login"),
              ],
        );
      }
      return page([
        entry("field", "fld", "credential", "Concealed", "op://vlt/itm/fld"),
      ]);
    });
    const user = show([source("onepassword")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(
      await dialog.findByRole("option", { name: /Engineering/ }),
    );
    expect(
      await dialog.findByRole("option", { name: /Stripe/ }),
    ).toBeInTheDocument();
    await user.type(dialog.getByRole("combobox"), "open");
    await waitFor(() =>
      expect(api.entries).toHaveBeenCalledWith("src-onepassword", {
        parent: "vlt",
        search: "open",
        cursor: undefined,
      }),
    );
    await waitFor(() =>
      expect(dialog.queryByRole("option", { name: /Stripe/ })).toBeNull(),
    );
    // The keyboard picks the lit row.
    await user.keyboard("{Enter}");
    await dialog.findByRole("option", { name: /credential/ });
    // The path holds what was picked, each part a way back.
    expect(
      dialog.getByRole("button", { name: "Engineering" }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "OpenAI" })).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(picked).toHaveBeenCalledWith({
      provider: "onepassword",
      ref: "op://vlt/itm/fld",
      label: ["Engineering", "OpenAI", "credential"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Enter in the search picks, and never submits the key form behind.
    expect(outerSubmit).not.toHaveBeenCalled();
    // The field's place is taken by the picked row.
    expect(screen.queryByLabelText("API key or secret")).toBeNull();
    expect(screen.getByText("credential")).toBeInTheDocument();
    expect(screen.getByText("Engineering / OpenAI")).toBeInTheDocument();
  });

  /** The picker open on two vaults, with the search "bet" held back until
   *  `answer` is called. */
  const searching = async () => {
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.entries.mockImplementation(async (_id, query) => {
      if (query?.parent) return page([]);
      if (!query?.search) {
        return page([
          entry("folder", "a", "Alpha"),
          entry("folder", "b", "Beta"),
        ]);
      }
      await held;
      return page(query.search === "bet" ? [entry("folder", "b", "Beta")] : []);
    });
    const user = show([source("onepassword")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByRole("option", { name: /Alpha/ });
    return { user, dialog, answer };
  };

  it("Enter right after typing searches, and never opens a row of the search before", async () => {
    const { user, dialog, answer } = await searching();
    // Alpha is lit. Enter lands before the typing has rested, and again
    // while the search is on its way.
    await user.type(dialog.getByRole("combobox"), "bet{Enter}{Enter}");
    expect(api.entries).toHaveBeenLastCalledWith("src-onepassword", {
      parent: undefined,
      search: "bet",
      cursor: undefined,
    });
    expect(dialog.queryByRole("button", { name: "Alpha" })).toBeNull();
    answer();
    await waitFor(() =>
      expect(dialog.queryByRole("option", { name: /Alpha/ })).toBeNull(),
    );
    await user.keyboard("{Enter}");
    expect(
      await dialog.findByRole("button", { name: "Beta" }),
    ).toBeInTheDocument();
  });

  it("keeps a level's rows while a search of it loads, and says nothing matches only once it knows", async () => {
    const { user, dialog, answer } = await searching();
    await user.type(dialog.getByRole("combobox"), "zzz{Enter}");
    expect(dialog.getByRole("option", { name: /Alpha/ })).toBeInTheDocument();
    expect(dialog.getByRole("listbox")).toHaveAttribute("aria-busy", "true");
    expect(dialog.queryByText(/Nothing matches/)).toBeNull();
    answer();
    expect(await dialog.findByText(/Nothing matches/)).toBeInTheDocument();
  });

  it("a click takes no row of the search before", async () => {
    const { user, dialog, answer } = await searching();
    const old = dialog.getByRole("option", { name: /Alpha/ });
    // Before the typing has rested, then while the search is on its way.
    await user.type(dialog.getByRole("combobox"), "bet");
    await user.click(old);
    await user.type(dialog.getByRole("combobox"), "{Enter}");
    await user.click(old);
    expect(old).toHaveAttribute("aria-disabled", "true");
    expect(dialog.queryByRole("button", { name: "Alpha" })).toBeNull();
    answer();
    await waitFor(() =>
      expect(dialog.queryByRole("option", { name: /Alpha/ })).toBeNull(),
    );
    await user.click(dialog.getByRole("option", { name: /Beta/ }));
    expect(
      await dialog.findByRole("button", { name: "Beta" }),
    ).toBeInTheDocument();
  });

  it("starts an answer at its first row, whatever was lit while it loaded", async () => {
    const { user, dialog, answer } = await searching();
    await user.type(dialog.getByRole("combobox"), "bet{Enter}{ArrowDown}");
    await user.hover(dialog.getByRole("option", { name: /Beta/ }));
    answer();
    await waitFor(() =>
      expect(dialog.queryByRole("option", { name: /Alpha/ })).toBeNull(),
    );
    expect(dialog.getByRole("option", { name: /Beta/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("never shows one level's rows in the place of the next", async () => {
    const { user, dialog } = await searching();
    let open: () => void = () => undefined;
    api.entries.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        open = resolve;
      });
      return page([entry("item", "b/i", "OpenAI")]);
    });
    await user.click(dialog.getByRole("option", { name: /Beta/ }));
    expect(dialog.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(dialog.queryByRole("option")).toBeNull();
    // An arrow pressed while nothing is listed leaves the first row lit.
    await user.keyboard("{ArrowDown}");
    open();
    expect(
      await dialog.findByRole("option", { name: /OpenAI/ }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("keeps the row the arrow keys light in sight", async () => {
    api.entries.mockResolvedValue(
      page(
        Array.from({ length: 30 }, (_, index) =>
          entry("folder", `v${String(index)}`, `Vault ${String(index)}`),
        ),
      ),
    );
    const scrolled = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(() => {});
    const user = show([source("onepassword")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByRole("option", { name: /Vault 29/ });
    scrolled.mockClear();
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    const third = dialog.getByRole("option", { name: /Vault 3$/ });
    expect(third).toHaveAttribute("aria-selected", "true");
    expect(scrolled.mock.contexts.at(-1)).toBe(third);
    expect(scrolled).toHaveBeenLastCalledWith({ block: "nearest" });
    scrolled.mockRestore();
  });

  it("says so in fixed words when 1Password cannot be reached", async () => {
    api.entries.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: null,
        message: "vendor words",
        details: [],
        requestId: null,
      }),
    );
    const user = show([source("onepassword")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from 1Password" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not reach 1Password. Try again.",
    );
    expect(document.body.textContent).not.toContain("vendor words");
  });
});

describe("the Bitwarden picker", () => {
  const PROJECT = "00000000-0000-4000-8000-000000000001";
  const SECRET = "00000000-0000-4000-8000-000000000002";

  it("drills project, secret, and picks the secret's id with its names", async () => {
    api.entries.mockImplementation(async (_id, query) =>
      query?.parent === PROJECT
        ? page([
            entry("field", SECRET, "OPENAI_API_KEY", null, `bw://${SECRET}`),
          ])
        : page([entry("folder", PROJECT, "Production")]),
    );
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Use a Bitwarden secret" }),
    );
    expect(dialog.getByRole("combobox")).toHaveAccessibleName(
      "Search projects",
    );
    await user.click(await dialog.findByRole("option", { name: /Production/ }));
    expect(api.entries).toHaveBeenLastCalledWith("src-bitwarden", {
      parent: PROJECT,
      search: undefined,
      cursor: undefined,
    });
    // The path holds the project, a way back.
    expect(
      await dialog.findByRole("button", { name: "Production" }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("combobox")).toHaveAccessibleName("Search secrets");
    await user.click(
      await dialog.findByRole("option", { name: /OPENAI_API_KEY/ }),
    );
    expect(picked).toHaveBeenCalledWith({
      provider: "bitwarden",
      ref: `bw://${SECRET}`,
      label: ["Production", "OPENAI_API_KEY"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(outerSubmit).not.toHaveBeenCalled();
    // The field's place is taken by the picked row.
    expect(screen.queryByLabelText("API key or secret")).toBeNull();
    expect(screen.getByText("OPENAI_API_KEY")).toBeInTheDocument();
    expect(screen.getByText("Production")).toBeInTheDocument();
  });

  it("says what to do when the machine account reads no project", async () => {
    api.entries.mockResolvedValue(page([]));
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(
        "No projects. Give the machine account access to one.",
      ),
    ).toBeInTheDocument();
  });

  it("says so in fixed words when Bitwarden cannot be reached", async () => {
    api.entries.mockRejectedValue(
      new V2ApiError({
        status: 503,
        code: null,
        message: "vendor words",
        details: [],
        requestId: null,
      }),
    );
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not reach Bitwarden. Try again.",
    );
    expect(document.body.textContent).not.toContain("vendor words");
  });
});

describe("a picked value", () => {
  const PICKED: KeySource = {
    provider: "onepassword",
    ref: "op://vlt/itm/fld",
    label: ["Engineering", "OpenAI", "credential"],
  };

  it("shows the whole of a long name, never cut short", async () => {
    const long: KeySource = {
      ...PICKED,
      label: [
        "OneCLI live test vault for agents",
        "OpenAI production",
        "credential",
      ],
    };
    show([source("onepassword")], { start: long });
    const where = await screen.findByText(
      "OneCLI live test vault for agents / OpenAI production",
    );
    expect(where).not.toHaveClass("truncate");
    expect(where).toHaveClass("wrap-anywhere");
  });

  it("checks it, in fixed words, and X goes back to pasting", async () => {
    api.check.mockRejectedValueOnce(
      new V2ApiError({
        status: 422,
        code: null,
        message: "vendor words",
        details: [{ field: "ref", issue: "not_header_safe", message: "x" }],
        requestId: null,
      }),
    );
    const user = show([source("onepassword")], { start: PICKED });
    await user.click(await screen.findByRole("button", { name: "Check" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      /^Found, but it has spaces/,
    );
    expect(api.check).toHaveBeenCalledWith(
      "src-onepassword",
      "op://vlt/itm/fld",
    );
    api.check.mockResolvedValueOnce({ found: true });
    await user.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Found.");
    await user.click(
      screen.getByRole("button", { name: "Stop using 1Password" }),
    );
    expect(picked).toHaveBeenLastCalledWith(null);
    expect(screen.getByLabelText("API key or secret")).toBeInTheDocument();
  });

  it("Change opens its provider's picker again", async () => {
    api.entries.mockResolvedValue(page([]));
    const user = show([source("onepassword")], { start: PICKED });
    await user.click(await screen.findByRole("button", { name: "Change" }));
    expect(
      await screen.findByRole("dialog", { name: "Use a 1Password field" }),
    ).toBeInTheDocument();
  });
});
