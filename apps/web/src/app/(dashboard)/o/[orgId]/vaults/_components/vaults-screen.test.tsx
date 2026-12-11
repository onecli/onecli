// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault, VaultListQuery } from "@/lib/api/v2-vaults";

// The address the screen reads and moves. The router (a real navigation)
// and the shallow pair (a move in place) are apart: see the stand-in.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(nav, "/o/o1/vaults"),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(query?: VaultListQuery) => Promise<V2Page<Vault>>>(),
  create: vi.fn<(name: string, key: string) => Promise<Vault>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  setLogo: vi.fn<(id: string, file: File) => Promise<{ logoUrl: string }>>(),
}));
// A picked image is "loaded" at once: jsdom loads no picture.
vi.mock("@/lib/preload-image", () => ({ preloadImage: async () => {} }));
vi.mock("@/lib/api/v2-vaults", () => ({ ...api, VAULTS_PAGE_SIZE: 50 }));

const { VaultsScreen } = await import("./vaults-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const vault = (n: number, over: Partial<Vault> = {}): Vault =>
  aVault({
    id: `v${n}`,
    name: `Vault ${n}`,
    slug: `vault-${n}`,
    sessionCount: n,
    serviceCount: n + 1,
    ...over,
  });

const page = (data: Vault[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number, issue: string | null = null) =>
  new V2ApiError({
    status,
    code: null,
    message: 'A vault with slug "x" already exists',
    details: issue ? [{ field: "id", issue, message: "from the api" }] : [],
    requestId: "req-7",
  });

const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <VaultsScreen orgId="o1" />
    </QueryClientProvider>,
  );
};

/** The vaults' names in order, from the table or from the grid's cards. */
const rowNames = () =>
  screen.queryByRole("table")
    ? screen
        .getAllByRole("row")
        .slice(1)
        .map((row) => within(row).getByRole("link").textContent)
    : within(screen.getByRole("list", { name: "Vaults" }))
        .getAllByRole("link")
        .map((link) => link.textContent);

const openMenu = async (name: string, item: string) => {
  await userEvent.click(
    screen.getByRole("button", { name: `More actions for ${name}` }),
  );
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};

afterEach(() => {
  // The image stand-in of one case, gone whether that case passed or not.
  vi.unstubAllGlobals();
  for (const fn of Object.values(api)) fn.mockReset();
  nav.reset();
  vi.mocked(toast.success).mockClear();
});

describe("the vaults screen: reading", () => {
  it("shows a skeleton, then each vault with its counts and a link built from its id", async () => {
    api.list.mockResolvedValue(page([vault(1), vault(2)]));
    show("?view=list");
    expect(screen.getByText("Loading vaults")).toBeInTheDocument();
    // The skeleton has the rows' shape: a cell for each column, so the
    // answer fills the table in place.
    const skeletonRow = screen.getAllByRole("row", { hidden: true })[1];
    expect(
      within(skeletonRow as HTMLElement).getAllByRole("cell", { hidden: true }),
    ).toHaveLength(5);
    expect(
      await screen.findByRole("link", { name: "Vault 1" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    expect(screen.queryByText("Loading vaults")).toBeNull();
    expect(
      screen.getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual(["Vault", "Services", "Active sessions", "Created", "Actions"]);
    const cells = within(screen.getAllByRole("row")[2] as HTMLElement)
      .getAllByRole("cell")
      .map((td) => td.textContent);
    expect(cells.slice(0, 3)).toEqual(["VVault 2", "3", "2"]);
    expect(api.list).toHaveBeenCalledWith({ q: "", cursor: null }, undefined);
    // One page of vaults: nothing to page through.
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("draws a vault's name as text, whatever it holds", async () => {
    const name = '<img src=x onerror="alert(1)">';
    api.list.mockResolvedValue(page([vault(1, { name })]));
    const { container } = show();
    expect(await screen.findByRole("link", { name })).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("builds a vault's link from its id, encoded, never from its name", async () => {
    api.list.mockResolvedValue(
      page([vault(1, { id: "../../auth/login", name: "javascript:alert(1)" })]),
    );
    show();
    expect(
      await screen.findByRole("link", { name: "javascript:alert(1)" }),
    ).toHaveAttribute("href", "/o/o1/v/..%2F..%2Fauth%2Flogin");
  });

  it("shows a slug under a name only where another vault shares that name", async () => {
    api.list.mockResolvedValue(
      page([
        vault(1, { name: "Engineering", slug: "engineering" }),
        vault(2, { name: " engineering ", slug: "engineering-2" }),
        vault(3, { name: "Staging", slug: "staging" }),
      ]),
    );
    show("?view=list");
    await screen.findByRole("link", { name: "Staging" });
    const rows = screen.getAllByRole("row").slice(1) as HTMLElement[];
    const firstCell = (row: HTMLElement) =>
      within(row).getAllByRole("cell")[0]?.textContent;
    expect(rows.map(firstCell)).toEqual([
      "EEngineeringengineering",
      "E engineering engineering-2",
      "SStaging",
    ]);
    // The link's name stays the vault's name alone.
    expect(screen.getByRole("link", { name: "Engineering" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1",
    );
  });

  it("says nothing about a vault's kind, in either view", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    for (const search of ["", "?view=list"]) {
      const { unmount } = show(search);
      const link = await screen.findByRole("link", { name: "Vault 1" });
      const holder = link.closest("li, tr");
      // The whole card or row, found: no holder would pass on nothing.
      expect(holder).toHaveTextContent("Vault 1");
      expect(holder?.textContent).not.toMatch(/private|shared|personal/i);
      unmount();
    }
  });

  it("draws every vault's tile the same way: its letter on the vault's saved colour, with no badge", async () => {
    api.list.mockResolvedValue(
      page([
        vault(1, { name: "Engineering", color: "plum" }),
        vault(2, { name: "Dana's vault", color: "clay" }),
      ]),
    );
    show();
    const tile = async (name: string) =>
      (await screen.findByRole("link", { name }))
        .closest("li")
        ?.querySelector('[aria-hidden="true"]');
    // The colour the API answers, whatever the name. No badge.
    expect(await tile("Engineering")).toHaveAttribute("data-color", "plum");
    expect(await tile("Engineering")).toHaveTextContent("E");
    expect(await tile("Dana's vault")).toHaveAttribute("data-color", "clay");
  });

  it("draws a vault's image in its tile, in the grid and the list, and its initials while it loads", async () => {
    const LOGO = "https://api.example.com/v2/vault-logos/v1/k1";
    api.list.mockResolvedValue(
      page([vault(1, { name: "Engineering", logoUrl: LOGO }), vault(2)]),
    );
    // jsdom loads no image: the tile shows the initials, as a slow image
    // or a broken one does.
    for (const search of ["", "?view=list"]) {
      const { unmount } = show(search);
      const holder = (
        await screen.findByRole("link", { name: "Engineering" })
      ).closest("li, tr");
      expect(
        holder?.querySelector('span[aria-hidden="true"]'),
      ).toHaveTextContent("E");
      unmount();
    }
    // Loaded, the image takes the tile's place.
    vi.stubGlobal(
      "Image",
      class extends EventTarget {
        src = "";
        complete = true;
        naturalWidth = 1;
        referrerPolicy = "";
        crossOrigin: string | null = null;
      },
    );
    show("?view=list");
    const row = (
      await screen.findByRole("link", { name: "Engineering" })
    ).closest("tr");
    expect(row?.querySelector("img")).toHaveAttribute("src", LOGO);
    expect(row?.querySelector("img")).toHaveAttribute("alt", "");
    expect(
      screen
        .getByRole("link", { name: "Vault 2" })
        .closest("tr")
        ?.querySelector("img"),
    ).toBeNull();
  });

  it("stacks a card's members as initials, four at most, then +N", async () => {
    const person = (n: number, name: string) => ({
      id: `u${n}`,
      name,
      email: `person${n}@example.com`,
      image: null,
    });
    api.list.mockResolvedValue(
      page([
        vault(1, {
          members: [
            person(1, "Dana Levi"),
            person(2, "person2@example.com"),
            person(3, "Omer"),
            person(4, "Yael Cohen"),
            person(5, "Noa Bar"),
          ],
          memberCount: 6,
        }),
        vault(2),
      ]),
    );
    show();
    const card = (await screen.findByRole("link", { name: "Vault 1" })).closest(
      "li",
    ) as HTMLElement;
    const strip = within(card).getByRole("list", { name: "Members" });
    const faces = within(strip).getAllByRole("img");
    expect(faces.map((face) => face.textContent)).toEqual([
      "DL",
      "PE",
      "OM",
      "+3",
    ]);
    expect(faces.map((face) => face.getAttribute("aria-label"))).toEqual([
      "Dana Levi",
      "person2@example.com",
      "Omer",
      "3 more",
    ]);
    expect(faces[0]).toHaveClass("size-8", "rounded-full", "ring-2");
    // A vault with nobody listed shows no strip at all.
    const bare = screen.getByRole("link", { name: "Vault 2" }).closest("li");
    expect(within(bare as HTMLElement).queryByRole("list")).toBeNull();
  });

  it("shows a failed read with its request id, and retries in place", async () => {
    api.list.mockRejectedValueOnce(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load your vaults"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText(/workspace|slug/i)).toBeNull();

    api.list.mockResolvedValue(page([vault(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Vault 1" }),
    ).toBeInTheDocument();
  });

  it("offers New vault when the person can use no vault here", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No vaults yet")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    // The header's button and the empty state's.
    expect(screen.getAllByRole("button", { name: "New vault" })).toHaveLength(
      2,
    );
  });
});

describe("the vaults screen: search", () => {
  it("asks the server once typing rests, and keeps the search in the URL", async () => {
    api.list.mockImplementation(async ({ q } = {}) =>
      q ? page([vault(2, { name: "Prod" })]) : page([vault(1), vault(2)]),
    );
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    // `delay: null`: the three keys go in without yielding to the event
    // loop. The default yields a task between keys, and on a loaded machine
    // that gap can outlast the 250 ms rest, which searches for "p" (seen in
    // a loaded run). The debounce is still what keeps "p" and "pr" from
    // being sent.
    await userEvent.type(
      screen.getByRole("searchbox", { name: "Search vaults and services" }),
      "pro",
      { delay: null },
    );
    await waitFor(() => expect(rowNames()).toEqual(["Prod"]));
    // One history entry for the search, not one per letter, and no call
    // for "p" or "pr".
    expect(nav.shallow.replace.mock.calls).toEqual([["/o/o1/vaults?q=pro"]]);
    expect(nav.shallow.push).not.toHaveBeenCalled();
    // A move in place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(api.list.mock.calls.map(([query]) => query?.q)).toEqual(["", "pro"]);
  });

  it("reads the search from a link, and fills the field with it", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show("?q=stag");
    await screen.findByRole("link", { name: "Vault 1" });
    expect(screen.getByRole("searchbox")).toHaveValue("stag");
    expect(api.list).toHaveBeenCalledWith(
      { q: "stag", cursor: null },
      undefined,
    );
  });

  it("trims and bounds a search from a link, as the API does", async () => {
    api.list.mockResolvedValue(page([]));
    show(`?q=${"%20".repeat(3)}${"x".repeat(150)}`);
    await screen.findByText("No vaults match");
    expect(api.list).toHaveBeenCalledWith(
      { q: "x".repeat(100), cursor: null },
      undefined,
    );
  });

  it("says no vault matches, as text, and clears the search", async () => {
    const q = "<b>nope</b>";
    api.list.mockImplementation(async ({ q: asked } = {}) =>
      asked ? page([]) : page([vault(1)]),
    );
    const { container } = show(`?q=${encodeURIComponent(q)}`);
    expect(await screen.findByText("No vaults match")).toBeInTheDocument();
    expect(screen.getByText(q)).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();

    // Two buttons clear the search here: the field's own and this one.
    const empty = container.querySelector<HTMLElement>('[data-slot="empty"]');
    expect(empty).not.toBeNull();
    expect(
      screen.getAllByRole("button", { name: "Clear search" }),
    ).toHaveLength(2);
    await userEvent.click(
      within(empty as HTMLElement).getByRole("button", {
        name: "Clear search",
      }),
    );
    expect(
      await screen.findByRole("link", { name: "Vault 1" }),
    ).toBeInTheDocument();
    expect(nav.shallow.replace).toHaveBeenLastCalledWith("/o/o1/vaults");
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("a new search starts at its first page", async () => {
    api.list.mockResolvedValue(page([vault(1)], "c9"));
    show("?cursor=c2");
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.type(screen.getByRole("searchbox"), "ab");
    await waitFor(() =>
      expect(nav.shallow.replace).toHaveBeenCalledWith("/o/o1/vaults?q=ab"),
    );
    expect(api.list).toHaveBeenLastCalledWith(
      { q: "ab", cursor: null },
      undefined,
    );
  });
});

describe("the vaults screen: pages", () => {
  const pages = () =>
    api.list.mockImplementation(async ({ cursor } = {}) =>
      cursor === "c2"
        ? page([vault(51), vault(52)], "c3")
        : cursor === "c3"
          ? page([vault(101)])
          : page([vault(1), vault(2)], "c2"),
    );

  it("walks forward with the API's cursor in the URL, and back", async () => {
    pages();
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    const pager = () =>
      within(screen.getByRole("navigation", { name: "Pages of vaults" }));
    expect(screen.getByText("Showing 1 to 2")).toBeInTheDocument();
    expect(
      pager().getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?cursor=c2");
    // The first page has nothing before it: not a link, not in tab order.
    const off = pager().getByLabelText("Go to previous page");
    expect(off).not.toHaveAttribute("href");
    expect(off).toHaveAttribute("aria-disabled", "true");

    await userEvent.click(
      pager().getByRole("link", { name: "Go to next page" }),
    );
    await screen.findByRole("link", { name: "Vault 51" });
    // A page of the list is its own history entry, made in place.
    expect(nav.shallow.push.mock.calls).toEqual([["/o/o1/vaults?cursor=c2"]]);
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // A move in place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(screen.getByText("Showing 51 to 52")).toBeInTheDocument();

    await userEvent.click(
      pager().getByRole("link", { name: "Go to next page" }),
    );
    await screen.findByRole("link", { name: "Vault 101" });
    expect(screen.getByText("Showing 101")).toBeInTheDocument();
    expect(pager().getByLabelText("Go to next page")).not.toHaveAttribute(
      "href",
    );

    const back = pager().getByRole("link", { name: "Go to previous page" });
    expect(back).toHaveAttribute("href", "/o/o1/vaults?cursor=c2");
    await userEvent.click(back);
    await screen.findByRole("link", { name: "Vault 51" });
    expect(
      pager().getByRole("link", { name: "Go to previous page" }),
    ).toHaveAttribute("href", "/o/o1/vaults");
  });

  it("keeps the search on every page link", async () => {
    api.list.mockImplementation(async ({ cursor } = {}) =>
      cursor === "c2" ? page([vault(51)], "c3") : page([vault(1)], "c2"),
    );
    show("?q=va");
    await screen.findByRole("link", { name: "Vault 1" });
    const next = screen.getByRole("link", { name: "Go to next page" });
    expect(next).toHaveAttribute("href", "/o/o1/vaults?q=va&cursor=c2");

    // Back from page 2 is the first page of the search, not of everything.
    await userEvent.click(next);
    await screen.findByRole("link", { name: "Vault 51" });
    expect(api.list).toHaveBeenLastCalledWith(
      { q: "va", cursor: "c2" },
      undefined,
    );
    expect(
      screen.getByRole("link", { name: "Go to previous page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?q=va");
    expect(
      screen.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?q=va&cursor=c3");
  });

  // The rows on screen are still page 1's while page 2 is on its way: the
  // text must not number them as page 2's, and Next must wait.
  it("says it is loading, and numbers no rows, until the next page lands", async () => {
    let land: (answer: V2Page<Vault>) => void = () => {};
    api.list.mockImplementation(({ cursor } = {}) =>
      cursor === "c2"
        ? new Promise<V2Page<Vault>>((resolve) => {
            land = resolve;
          })
        : Promise.resolve(page([vault(1), vault(2)], "c2")),
    );
    show("?view=list");
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.click(
      screen.getByRole("link", { name: "Go to next page" }),
    );
    expect(await screen.findByText("Loading vaults…")).toBeInTheDocument();
    expect(screen.queryByText(/^Showing/)).toBeNull();
    expect(rowNames()).toEqual(["Vault 1", "Vault 2"]);
    expect(screen.getByRole("table").closest("[aria-busy]")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByLabelText("Go to next page")).not.toHaveAttribute(
      "href",
    );

    land(page([vault(51)]));
    expect(await screen.findByText("Showing 51")).toBeInTheDocument();
    expect(rowNames()).toEqual(["Vault 51"]);
    expect(screen.queryByText("Loading vaults…")).toBeNull();
  });

  it("opened on a later page from a link, offers the first page and claims no row numbers", async () => {
    pages();
    show("?cursor=c2");
    await screen.findByRole("link", { name: "Vault 51" });
    expect(api.list).toHaveBeenCalledWith({ q: "", cursor: "c2" }, undefined);
    expect(screen.getByRole("link", { name: "First page" })).toHaveAttribute(
      "href",
      "/o/o1/vaults",
    );
    expect(screen.queryByLabelText("Go to previous page")).toBeNull();
    expect(
      screen.getByText("Showing a later page of vaults"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Showing \d/)).toBeNull();
  });

  it("a page link the API no longer takes is a dead link, not a failure", async () => {
    api.list.mockRejectedValue(refusal(400));
    show("?q=va&cursor=forged");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(screen.queryByText("Could not load your vaults")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?q=va");
  });

  it("a later page that came back empty also leads to the first page", async () => {
    api.list.mockResolvedValue(page([]));
    show("?cursor=c2");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(screen.queryByText("No vaults yet")).toBeNull();
  });
});

describe("the vaults screen: New vault", () => {
  const openNew = async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.click(screen.getByRole("button", { name: "New vault" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "New vault" }),
    );
    // The dialog starts with a suggested name (its own case below). The
    // cases here start from an empty field.
    await userEvent.clear(dialog.getByRole("textbox", { name: "Name" }));
    return dialog;
  };

  it("starts with Engineering as the name, selected, and makes that vault as it is", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.click(screen.getByRole("button", { name: "New vault" }));
    const dialog = within(
      await screen.findByRole("dialog", { name: "New vault" }),
    );
    const field = dialog.getByRole<HTMLInputElement>("textbox", {
      name: "Name",
    });
    expect(field).toHaveValue("Engineering");
    // Selected whole: typing replaces it.
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe("Engineering".length);
    expect(dialog.getByTestId("vault-tile")).toHaveTextContent("E");
    const submit = dialog.getByRole("button", { name: "Create vault" });
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0]?.[0]).toBe("Engineering");
  });

  it("starts with the first free name when Engineering is taken", async () => {
    api.list.mockResolvedValue(
      page([
        vault(1, { name: "Engineering" }),
        vault(2, { name: "engineering 2" }),
      ]),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "New vault" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "New vault" }),
    );
    const field = dialog.getByRole<HTMLInputElement>("textbox", {
      name: "Name",
    });
    await waitFor(() => expect(field).toHaveValue("Engineering 3"));
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe("Engineering 3".length);
    expect(dialog.queryByRole("button", { name: /^Use / })).toBeNull();
  });

  it("offers the next free name under a taken one, and still lets it be sent", async () => {
    api.list.mockResolvedValue(page([vault(1, { name: "Production" })]));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "New vault" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "New vault" }),
    );
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "production");
    expect(field).toHaveAccessibleDescription(
      /There is already a vault named Production\./,
    );
    // Advice, not a refusal: the field is not marked wrong.
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(dialog.getByRole("button", { name: "Create vault" })).toBeEnabled();

    await userEvent.click(
      dialog.getByRole("button", { name: "Use production 2" }),
    );
    expect(field).toHaveValue("production 2");
    expect(field).toHaveFocus();
    expect(dialog.queryByText(/There is already a vault/)).toBeNull();
  });

  it("draws the vault's tile beside the name, following what is typed", async () => {
    const dialog = await openNew();
    const tile = dialog.getByTestId("vault-tile");
    expect(tile).toHaveAttribute("aria-hidden", "true");
    // No name: no letter to draw.
    expect(tile).toHaveTextContent("?");
    await userEvent.type(
      dialog.getByRole("textbox", { name: "Name" }),
      "model keys",
    );
    expect(tile).toHaveTextContent("M");
  });

  it("stops a name the API would refuse, in the field, without a call", async () => {
    const dialog = await openNew();
    const submit = dialog.getByRole("button", { name: "Create vault" });
    // Nothing typed: nothing to send.
    expect(submit).toBeDisabled();
    const field = dialog.getByRole("textbox", { name: "Name" });
    expect(field).toHaveFocus();
    // The rule is said only when a name breaks it, not under the field.
    expect(field).not.toHaveAccessibleDescription();
    expect(dialog.queryByText(/2 to 50 characters/)).toBeNull();

    await userEvent.type(field, "a");
    await userEvent.click(submit);
    expect(dialog.getByRole("alert")).toHaveTextContent(
      "Use at least 2 characters for the name.",
    );
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription(
      /Use at least 2 characters for the name\./,
    );
    expect(api.create).not.toHaveBeenCalled();

    // Typing again clears the message.
    await userEvent.type(field, "b");
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(field).not.toHaveAttribute("aria-invalid");
  });

  it("makes the vault with the trimmed name, then opens it", async () => {
    api.create.mockResolvedValue(vault(9, { name: "Staging" }));
    const dialog = await openNew();
    await userEvent.type(
      dialog.getByRole("textbox", { name: "Name" }),
      "  Staging {Enter}",
    );
    // Another page: a real navigation. A move in place would change the
    // address and open nothing.
    await waitFor(() =>
      expect(nav.router.push.mock.calls).toEqual([["/o/o1/v/v9"]]),
    );
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0]?.[0]).toBe("Staging");
    expect(api.create.mock.calls[0]?.[1]).toMatch(/^[\x21-\x7e]{8,255}$/);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Vault created");
    // The list is read again: the sidebar and the table share it. (Once
    // more before that, when the dialog opened, for the tile's colour.)
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(3));
  });

  it("draws the tile in the colour the vault will get: the one the vaults there use least", async () => {
    api.list.mockResolvedValue(
      page([vault(1, { color: "navy" }), vault(2, { color: "steel" })]),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "New vault" }),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("vault-tile")).toHaveAttribute(
        "data-color",
        "plum",
      ),
    );
  });

  describe("with an image", () => {
    // jsdom gives a picked file no address to draw it from.
    Object.assign(URL, {
      createObjectURL: () => "blob:picked",
      revokeObjectURL: () => {},
    });
    const png = () => new File(["png"], "logo.png", { type: "image/png" });
    const pickImage = async (dialog: ReturnType<typeof within>, file: File) => {
      const button = dialog.getByRole("button", { name: /vault image/ });
      const input = button.previousElementSibling as HTMLInputElement;
      await userEvent.upload(input, file);
    };

    it("the tile is a button that picks the vault's image, and draws the one picked", async () => {
      const dialog = await openNew();
      expect(
        dialog.getByRole("button", { name: "Add vault image" }),
      ).toContainElement(dialog.getByTestId("vault-tile"));
      await pickImage(dialog, png());
      expect(
        dialog.getByRole("button", { name: "Change vault image" }),
      ).toBeInTheDocument();
      // Nothing is sent until the vault is made.
      expect(api.setLogo).not.toHaveBeenCalled();
    });

    it("makes the vault, then gives it the picked image", async () => {
      api.create.mockResolvedValue(vault(9, { name: "Staging" }));
      api.setLogo.mockResolvedValue({ logoUrl: "/v2/vault-logos/k1" });
      const dialog = await openNew();
      const file = png();
      await pickImage(dialog, file);
      await userEvent.type(
        dialog.getByRole("textbox", { name: "Name" }),
        "Staging{Enter}",
      );
      await waitFor(() =>
        expect(nav.router.push.mock.calls).toEqual([["/o/o1/v/v9"]]),
      );
      expect(api.setLogo.mock.calls).toEqual([["v9", file]]);
      expect(toast.success).toHaveBeenCalledWith("Vault created");
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("an image the API refuses still leaves the vault made, and says so", async () => {
      api.create.mockResolvedValue(vault(9, { name: "Staging" }));
      api.setLogo.mockRejectedValue(refusal(500));
      const dialog = await openNew();
      await pickImage(dialog, png());
      await userEvent.type(
        dialog.getByRole("textbox", { name: "Name" }),
        "Staging{Enter}",
      );
      await waitFor(() =>
        expect(nav.router.push.mock.calls).toEqual([["/o/o1/v/v9"]]),
      );
      expect(toast.error).toHaveBeenCalledWith(
        "The vault was created, but its image was not saved. Add it from the vault's page.",
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("a file that is not a picture is refused before anything is sent", async () => {
      const dialog = await openNew();
      const button = dialog.getByRole("button", { name: "Add vault image" });
      const input = button.previousElementSibling as HTMLInputElement;
      vi.mocked(toast.error).mockClear();
      await userEvent.upload(
        input,
        new File(["x"], "notes.txt", { type: "text/plain" }),
        { applyAccept: false },
      );
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(
        dialog.getByRole("button", { name: "Add vault image" }),
      ).toBeInTheDocument();
    });

    it("the tile, with the plus on its corner, opens the picker", async () => {
      const dialog = await openNew();
      const tile = dialog.getByRole("button", { name: "Add vault image" });
      const input = tile.previousElementSibling as HTMLInputElement;
      const opened = vi.spyOn(input, "click");
      await userEvent.click(tile);
      expect(opened).toHaveBeenCalledTimes(1);
    });
  });

  it("shows a failure in the dialog, and a retry of the same name repeats its key", async () => {
    api.create.mockRejectedValueOnce(refusal(500));
    const dialog = await openNew();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.type(field, "Staging{Enter}");
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Could not create the vault. Nothing changed. Try again.",
    );
    expect(dialog.getByRole("alert")).toHaveTextContent("req-7");
    expect(dialog.getByRole("alert")).not.toHaveTextContent(/workspace|slug/i);
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();

    // The same name again: the same request, so the same key. If the
    // first call did make the vault, the API answers with it, not a twin.
    api.create.mockRejectedValueOnce(refusal(500));
    await userEvent.click(dialog.getByRole("button", { name: "Create vault" }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
    expect(api.create.mock.calls[1]?.[1]).toBe(api.create.mock.calls[0]?.[1]);

    // Another name is another request: a new key.
    api.create.mockResolvedValue(vault(9));
    await userEvent.type(field, " 2{Enter}");
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(3));
    expect(api.create.mock.calls[2]?.[0]).toBe("Staging 2");
    expect(api.create.mock.calls[2]?.[1]).not.toBe(
      api.create.mock.calls[0]?.[1],
    );
  });

  it("does not send twice while the first call is running", async () => {
    let finish: (made: Vault) => void = () => {};
    api.create.mockReturnValue(
      new Promise<Vault>((resolve) => {
        finish = resolve;
      }),
    );
    const dialog = await openNew();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.type(field, "Staging{Enter}");
    const busy = await dialog.findByRole("button", { name: "Creating…" });
    expect(busy).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.type(field, "{Enter}");
    await userEvent.keyboard("{Escape}");
    // Still open, still one call: closing would hide how it ends.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(api.create).toHaveBeenCalledTimes(1);
    finish(vault(9));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("starts from the suggested name again after Cancel", async () => {
    const dialog = await openNew();
    await userEvent.type(dialog.getByRole("textbox", { name: "Name" }), "a");
    await userEvent.click(dialog.getByRole("button", { name: "Create vault" }));
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "New vault" }));
    const again = within(await screen.findByRole("dialog"));
    expect(again.getByRole("textbox", { name: "Name" })).toHaveValue(
      "Engineering",
    );
    expect(again.queryByRole("alert")).toBeNull();
  });
});

describe("the vaults screen: Rename", () => {
  const openRename = async () => {
    api.list.mockResolvedValue(page([vault(1), vault(2)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await openMenu("Vault 2", "Rename");
    return within(await screen.findByRole("dialog", { name: "Rename vault" }));
  };

  it("starts from the vault's name, and saves the new one to that vault", async () => {
    api.rename.mockResolvedValue(vault(2, { name: "Prod" }));
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    expect(field).toHaveValue("Vault 2");
    await userEvent.clear(field);
    await userEvent.type(field, "Prod");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.rename).toHaveBeenCalledTimes(1);
    expect(api.rename).toHaveBeenCalledWith("v2", "Prod");
    expect(toast.success).toHaveBeenCalledWith("Vault renamed");
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    // The keyboard is back on the row's menu, not at the top of the page.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "More actions for Vault 2" }),
      ).toHaveFocus(),
    );
  });

  it("an unchanged name cannot be saved: Save waits for an edit", async () => {
    const dialog = await openRename();
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.type(
      dialog.getByRole("textbox", { name: "Name" }),
      "{Enter}",
    );
    expect(api.rename).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it.each([
    [409, "Could not rename the vault just now. Nothing changed. Try again."],
    [403, "You don't have permission to manage this vault."],
    [404, "This vault no longer exists."],
  ])("explains a %i in the dialog, in our words", async (status, message) => {
    api.rename.mockRejectedValue(refusal(status));
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.type(field, " b{Enter}");
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/workspace|slug|req-7/i);
    expect(field).toHaveValue("Vault 2 b");
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("the vaults screen: a vault's menu", () => {
  it("offers Rename and Delete vault, and nothing the API cannot do", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Vault 1" }),
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Rename",
      "Delete vault",
    ]);
    // Red text on the menu's plain focus fill. The menu's own destructive
    // variant puts a red tint under it, which is under AA when focused.
    const remove = items[1] as HTMLElement;
    expect(remove).toHaveClass("text-destructive", "focus:text-destructive");
    expect(remove).toHaveClass("focus:bg-accent");
    expect(remove).toHaveAttribute("data-variant", "default");
  });

  it("has no menu for a vault the person only uses, in either view", async () => {
    for (const search of ["", "?view=list"]) {
      api.list.mockResolvedValue(
        page([vault(1), vault(2, { canManage: false })]),
      );
      const { unmount } = show(search);
      await screen.findByRole("link", { name: "Vault 2" });
      expect(
        screen.getByRole("button", { name: "More actions for Vault 1" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "More actions for Vault 2" }),
      ).toBeNull();
      unmount();
    }
  });

  it("gives every vault its menu, a person's first vault too, in either view", async () => {
    for (const search of ["", "?view=list"]) {
      api.list.mockResolvedValue(
        page([vault(1, { name: "Dana's vault" }), vault(2)]),
      );
      const { unmount } = show(search);
      await screen.findByRole("link", { name: "Dana's vault" });
      for (const name of ["Dana's vault", "Vault 2"])
        expect(
          screen.getByRole("button", { name: `More actions for ${name}` }),
        ).toBeInTheDocument();
      unmount();
    }
  });
});

describe("the vaults screen: Delete", () => {
  const openDelete = async () => {
    api.list.mockResolvedValue(page([vault(1), vault(2)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await openMenu("Vault 2", "Delete vault");
    return within(
      await screen.findByRole("alertdialog", { name: "Delete Vault 2?" }),
    );
  };

  it("says what goes with the vault, and does nothing on Cancel", async () => {
    const dialog = await openDelete();
    expect(
      dialog.getByText(
        "Its 3 services are deleted with it, and its 2 agent sessions end. This cannot be undone.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.remove).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "More actions for Vault 2" }),
      ).toHaveFocus(),
    );
  });

  // The row is gone with its menu button: the keyboard goes to New vault.
  it("puts the keyboard on New vault once the deleted row is gone", async () => {
    api.remove.mockResolvedValue(undefined);
    const dialog = await openDelete();
    api.list.mockResolvedValue(page([vault(1)]));
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(rowNames()).toEqual(["Vault 1"]));
    expect(screen.getByRole("button", { name: "New vault" })).toHaveFocus();
  });

  it("deletes that vault once, then reads the list again", async () => {
    api.remove.mockResolvedValue(undefined);
    const dialog = await openDelete();
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.remove).toHaveBeenCalledTimes(1);
    expect(api.remove.mock.calls[0]?.[0]).toBe("v2");
    expect(toast.success).toHaveBeenCalledWith("Vault deleted");
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it.each([
    [
      409,
      "last_vault",
      "This is the organization's last vault, so it cannot be deleted.",
    ],
    [403, null, "You don't have permission to manage this vault."],
  ])("stays open on a %i and explains it", async (status, issue, message) => {
    api.remove.mockRejectedValue(refusal(status, issue));
    const dialog = await openDelete();
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent(/workspace|slug/i);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("does not send twice while the first call is running", async () => {
    let finish: () => void = () => {};
    api.remove.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const dialog = await openDelete();
    await userEvent.click(dialog.getByRole("button", { name: "Delete vault" }));
    const busy = await dialog.findByRole("button", { name: "Deleting…" });
    expect(busy).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(api.remove).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });
});

describe("the vaults screen: grid and list", () => {
  const NOW = Date.parse("2026-11-27T12:00:00.000Z");

  it("shows cards by default: tile, name, counts, last use and a menu", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    try {
      api.list.mockResolvedValue(
        page([
          vault(1, {
            name: "Engineering",
            serviceCount: 5,
            sessionCount: 2,
            lastUsedAt: "2026-11-27T11:58:00.000Z",
          }),
          vault(2, {
            name: "Solo",
            serviceCount: 1,
            sessionCount: 1,
            lastUsedAt: null,
          }),
        ]),
      );
      show();
      const link = await screen.findByRole("link", { name: "Engineering" });
      expect(link).toHaveAttribute("href", "/o/o1/v/v1");
      // Control: no table in the grid.
      expect(screen.queryByRole("table")).toBeNull();
      const card = link.closest("li") as HTMLElement;
      expect(within(card).getByText("E")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(
        within(card).getByText("5 services · 2 active sessions"),
      ).toBeInTheDocument();
      expect(within(card).getByText("Used 2 minutes ago")).toHaveAttribute(
        "datetime",
        "2026-11-27T11:58:00.000Z",
      );
      expect(
        within(card).getByRole("button", {
          name: "More actions for Engineering",
        }),
      ).toBeInTheDocument();
      // One of each: singular words, and a vault never used.
      const solo = screen
        .getByRole("link", { name: "Solo" })
        .closest("li") as HTMLElement;
      expect(
        within(solo).getByText("1 service · 1 active session"),
      ).toBeInTheDocument();
      expect(within(solo).getByText("Not used yet")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the last page with a dashed New vault card that opens the dialog", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    const card = screen.getByRole("button", {
      name: /Shared with the people you pick/,
    });
    await userEvent.click(card);
    expect(
      await screen.findByRole("dialog", { name: "New vault" }),
    ).toBeInTheDocument();
  });

  it("has no New vault card on a page with more after it (control)", async () => {
    api.list.mockResolvedValue(page([vault(1)], "c2"));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    expect(
      screen.queryByRole("button", { name: /Shared with the people you pick/ }),
    ).toBeNull();
    // The pager is there in the grid too.
    expect(
      screen.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?cursor=c2");
  });

  it("switches to the list and back, keeping the page and the search in the URL", async () => {
    api.list.mockResolvedValue(page([vault(1)], "c3"));
    show("?q=va&cursor=c2");
    await screen.findByRole("link", { name: "Vault 1" });
    const grid = screen.getByRole("radio", { name: "Grid" });
    expect(grid).toHaveAttribute("aria-checked", "true");

    await userEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(nav.shallow.replace).toHaveBeenLastCalledWith(
      "/o/o1/vaults?q=va&cursor=c2&view=list",
    );
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "List" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // The list's next link keeps the view.
    expect(
      screen.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/vaults?q=va&cursor=c3&view=list");

    await userEvent.click(screen.getByRole("radio", { name: "Grid" }));
    expect(nav.shallow.replace).toHaveBeenLastCalledWith(
      "/o/o1/vaults?q=va&cursor=c2",
    );
    // A view is not a place to go Back to, and not a navigation.
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("table")).toBeNull());
  });

  it("does nothing on a click on the view that is on (control)", async () => {
    api.list.mockResolvedValue(page([vault(1)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await userEvent.click(screen.getByRole("radio", { name: "Grid" }));
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
  });

  it("opens Rename and Delete from a card's menu", async () => {
    api.list.mockResolvedValue(page([vault(1), vault(2)]));
    show();
    await screen.findByRole("link", { name: "Vault 1" });
    await openMenu("Vault 2", "Rename");
    expect(
      await screen.findByRole("dialog", { name: /Rename/ }),
    ).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await openMenu("Vault 2", "Delete vault");
    expect(
      await screen.findByRole("alertdialog", { name: "Delete Vault 2?" }),
    ).toBeInTheDocument();
  });
});
