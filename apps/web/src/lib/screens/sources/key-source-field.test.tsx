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
  capabilities: {
    browse: provider === "onepassword",
    search: provider === "bitwarden",
  },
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
      host="api.openai.com"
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
      await screen.findByRole("dialog", { name: "Use a Bitwarden login" }),
    ).toBeInTheDocument();
  });
});

describe("the Keeper picker", () => {
  it("drills record, then field, and picks the reference with names", async () => {
    const REF = "keeper://qnXEdBFVi2Gm1UFehAsjew/field/password";
    api.entries.mockImplementation(async (_id, query) =>
      query?.parent
        ? page([entry("field", REF, "Password", "password", REF)])
        : page([
            entry("item", "qnXEdBFVi2Gm1UFehAsjew", "GitHub", "login"),
            entry("item", "otherRecordUid0000000", "Stripe", "login"),
          ]),
    );
    const user = show([source("keepersecurity")]);
    await user.click(
      await screen.findByRole("button", {
        name: "Use a value from Keeper Security",
      }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Use a Keeper field" }),
    ).toBeInTheDocument();
    await user.click(await dialog.findByRole("option", { name: /GitHub/ }));
    await waitFor(() =>
      expect(api.entries).toHaveBeenCalledWith("src-keepersecurity", {
        parent: "qnXEdBFVi2Gm1UFehAsjew",
        search: undefined,
        cursor: undefined,
      }),
    );
    // The record is in the path, a way back.
    expect(dialog.getByRole("button", { name: "GitHub" })).toBeInTheDocument();
    await user.click(await dialog.findByRole("option", { name: /Password/ }));
    expect(picked).toHaveBeenCalledWith({
      provider: "keepersecurity",
      ref: REF,
      label: ["GitHub", "Password"],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows a retry loading until Keeper answers", async () => {
    type Listed = Awaited<ReturnType<typeof api.entries>>;
    let answer: (rows: Listed) => void = () => {};
    api.entries.mockRejectedValueOnce(new Error("down")).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const user = show([source("keepersecurity")]);
    await user.click(
      await screen.findByRole("button", {
        name: "Use a value from Keeper Security",
      }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(await dialog.findByRole("button", { name: "Try again" }));
    // Nothing was listed yet, so the retry shows the list loading.
    expect(
      await dialog.findByRole("status", { name: "Loading" }),
    ).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Try again" })).toBeNull();
    answer(page([entry("item", "qnXEdBFVi2Gm1UFehAsjew", "GitHub", "login")]));
    expect(
      await dialog.findByRole("option", { name: /GitHub/ }),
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
  it("finds by the key's host, shows who was found, and picks the password", async () => {
    api.entries.mockResolvedValue(
      page([
        entry(
          "field",
          "password",
          "Password",
          "ada@x.io · api.openai.com",
          "bw://it-1/password",
        ),
        entry(
          "field",
          "username",
          "Username",
          "ada@x.io · api.openai.com",
          "bw://it-1/username",
        ),
      ]),
    );
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Website")).toHaveValue("api.openai.com");
    // Nothing is asked before Find: the person approves each ask.
    expect(api.entries).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Find" }));
    expect(
      await dialog.findByText("Found: ada@x.io · api.openai.com"),
    ).toBeInTheDocument();
    expect(api.entries).toHaveBeenCalledWith("src-bitwarden", {
      parent: undefined,
      search: "api.openai.com",
      cursor: undefined,
    });
    await user.click(dialog.getByRole("button", { name: "Use password" }));
    expect(picked).toHaveBeenCalledWith({
      provider: "bitwarden",
      ref: "bw://it-1/password",
      label: ["ada@x.io · api.openai.com", "Password"],
    });
  });

  it("with no single login found, says several may match and offers the item id", async () => {
    api.entries.mockResolvedValue(page([]));
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Find" }));
    expect(await dialog.findByRole("status")).toHaveTextContent(
      "No single login found for api.openai.com. If several logins match, paste the item id instead.",
    );
    await user.click(
      dialog.getByRole("button", { name: "paste the item id instead" }),
    );
    expect(dialog.getByLabelText("Item id")).toBeInTheDocument();
  });

  it("Enter in the website finds, and never submits the key form behind", async () => {
    api.entries.mockResolvedValue(page([]));
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Website"), "{Enter}");
    await dialog.findByText(/^No single login found/);
    expect(api.entries).toHaveBeenCalled();
    expect(outerSubmit).not.toHaveBeenCalled();
    // Nothing found: nothing to use, and it looks so.
    const use = dialog.getByRole("button", { name: "Use password" });
    expect(use).toBeDisabled();
    expect(use).not.toHaveAttribute("data-variant", "brand");
    // Enter in the item id field stays inside too.
    await user.click(
      dialog.getByRole("button", { name: "Paste an item id instead" }),
    );
    await user.type(dialog.getByLabelText("Item id"), "x{Enter}");
    expect(outerSubmit).not.toHaveBeenCalled();
  });

  it("takes a pasted item id and the username, and refuses what is not an id", async () => {
    const user = show([source("bitwarden")]);
    await user.click(
      await screen.findByRole("button", { name: "Use a value from Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(
      dialog.getByRole("button", { name: "Paste an item id instead" }),
    );
    await user.type(dialog.getByLabelText("Item id"), "../x");
    await user.click(dialog.getByRole("radio", { name: "Username" }));
    await user.click(dialog.getByRole("button", { name: "Use username" }));
    expect(dialog.getByRole("alert")).toHaveTextContent(
      "This is not a Bitwarden item id.",
    );
    expect(picked).not.toHaveBeenCalled();
    await user.clear(dialog.getByLabelText("Item id"));
    await user.type(dialog.getByLabelText("Item id"), "it-9");
    await user.click(dialog.getByRole("button", { name: "Use username" }));
    expect(picked).toHaveBeenCalledWith({
      provider: "bitwarden",
      ref: "bw://it-9/username",
      label: ["it-9", "Username"],
    });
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
