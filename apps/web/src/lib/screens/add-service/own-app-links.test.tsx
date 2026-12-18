// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import type { OrgAppSummary } from "@/lib/api/v2-org-apps";
import type { AppClient } from "@/lib/screens/org-apps/org-app-words";

const appsApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId?: string) => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const servicesApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Service>>(),
}));
vi.mock("@/lib/api/v2-services", () => servicesApi);

// The request link of this build. Pinned, so the run reads the same
// whatever the environment sets. Its tile is a link whose name ends in
// "GitHub", so an app's tile is looked up by the start of its name.
vi.mock("@/lib/components/request-app-slot", async () => {
  const { LocalRequestAppSlot } =
    await import("@/lib/components/request-app-slot-local");
  return { RequestAppSlot: LocalRequestAppSlot };
});

// The connect window: this page's own window stands in for it. It is open
// (`closed` is false), which is all the step reads of it.
const popup = vi.hoisted(() => ({
  open: vi.fn<() => Window | null>(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

const { AppGrid } = await import("./app-grid");
const { ConnectAppStep, vaultDestination } = await import("./connect-app-step");
const { ownAppLink, ownAppWords } = await import("./own-app-links");

const app = (id: string, name: string, over: Partial<App> = {}): App => ({
  id,
  name,
  description: `What ${name} does.`,
  icon: "/icons/app.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
  ...over,
});

const GITHUB = app("github", "GitHub", { setup: "needs_setup" });
const SLACK = app("slack", "Slack");

const own = (
  provider: string,
  over: Partial<OrgAppSummary> = {},
): OrgAppSummary => ({
  provider,
  name: provider,
  icon: `/icons/${provider}.svg`,
  darkIcon: null,
  group: null,
  hint: null,
  fields: [],
  configured: false,
  enabled: false,
  hasClientSecret: false,
  serverApp: true,
  ...over,
});

const SAVED = { configured: true, enabled: true, hasClientSecret: true };

const withQueries = (children: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {children}
    </QueryClientProvider>,
  );

afterEach(() => {
  appsApi.list.mockReset();
  servicesApi.get.mockReset();
  popup.open.mockReset();
});

describe("the way from Add service to an app's OAuth app page", () => {
  it("is not there while the list of own apps is not read", () => {
    expect(ownAppLink("o1", undefined, "github")).toBeNull();
  });

  it("is not there for an app the list does not hold", () => {
    expect(ownAppLink("o1", [own("slack")], "github")).toBeNull();
    expect(ownAppLink("o1", [], "github")).toBeNull();
  });

  it("is the app's page in this organization, with whose OAuth app is in use", () => {
    expect(ownAppLink("o1", [own("slack"), own("github")], "github")).toEqual({
      client: "server",
      href: "/o/o1/settings/apps/github",
    });
    expect(ownAppLink("o2", [own("github", SAVED)], "github")).toEqual({
      client: "own",
      href: "/o/o2/settings/apps/github",
    });
    expect(
      ownAppLink("o1", [own("github", { serverApp: false })], "github"),
    ).toEqual({ client: "none", href: "/o/o1/settings/apps/github" });
  });

  it("keeps an id with a slash inside one part of the address", () => {
    expect(ownAppLink("o1", [own("a/b")], "a/b")?.href).toBe(
      "/o/o1/settings/apps/a%2Fb",
    );
  });

  it("matches the whole id, not its start", () => {
    expect(ownAppLink("o1", [own("github-app")], "github")).toBeNull();
  });
});

describe("the line under a picked app", () => {
  it("says whose OAuth app is used, and what the link does", () => {
    expect(ownAppWords("server")).toEqual({
      sentence: "Uses OneCLI's OAuth app.",
      link: "Use your own",
    });
    expect(ownAppWords("own")).toEqual({
      sentence: "Uses your organization's own OAuth app.",
      link: "Change it",
    });
  });

  it("does not say an own app is used when it is off or has no secret", () => {
    const unused: AppClient[] = ["own_off", "own_no_secret"];
    for (const client of unused) {
      const words = ownAppWords(client);
      expect(words?.sentence).toBe(
        "Uses OneCLI's OAuth app. Your organization's own is not in use.",
      );
      expect(words?.link).toBe("See why");
    }
  });

  it("has nothing to say of an app that cannot sign in yet", () => {
    expect(ownAppWords("none")).toBeNull();
  });
});

describe("Add service: an app that needs setup", () => {
  const draw = (ownAppLinkOf?: Parameters<typeof AppGrid>[0]["ownAppLink"]) => {
    appsApi.list.mockResolvedValue({ data: [GITHUB, SLACK], nextCursor: null });
    return withQueries(
      <AppGrid
        vaultId="v1"
        onPick={() => undefined}
        ownAppLink={ownAppLinkOf}
      />,
    );
  };

  it("is a link to its OAuth app page for a person who may see that page", async () => {
    draw((id) => ownAppLink("o1", [own("github", { serverApp: false })], id));
    const link = await screen.findByRole("link", { name: /^GitHub/ });
    expect(link).toHaveAttribute("href", "/o/o1/settings/apps/github");
    expect(link).toHaveTextContent("Needs setup");
    expect(link).toHaveAccessibleName(
      "GitHub, Needs setup: add its OAuth app in Settings",
    );
  });

  it("is words alone, with no link and no button, for everyone else", async () => {
    draw();
    await screen.findByText("GitHub");
    expect(screen.queryByRole("link", { name: /^GitHub/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^GitHub/ })).toBeNull();
    expect(screen.getByText("GitHub").closest("li")).toHaveTextContent(
      "Needs setup",
    );
    expect(screen.queryByText(/Choose the app to add one/)).toBeNull();
  });

  it("is words alone when the list of own apps does not hold it", async () => {
    draw((id) => ownAppLink("o1", [own("slack")], id));
    await screen.findByText("GitHub");
    expect(screen.queryByRole("link", { name: /^GitHub/ })).toBeNull();
    expect(screen.queryByText(/Choose the app to add one/)).toBeNull();
  });

  it("leaves an app that can connect a button, never a link", async () => {
    draw((id) => ownAppLink("o1", [own("github"), own("slack")], id));
    expect(
      await screen.findByRole("button", { name: /Slack/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Slack/ })).toBeNull();
  });
});

describe("Add service: the line under Connect", () => {
  // The window is opened by the press on Connect in the grid. `null` is a
  // window the browser held back: the step stops, and the line shows.
  const step = (
    ownApp?: ReturnType<typeof ownAppLink>,
    win: Window | null = null,
  ) =>
    withQueries(
      <ConnectAppStep
        app={SLACK}
        destination={vaultDestination({
          id: "v1",
          name: "Engineering",
          color: "navy",
        })}
        onBack={() => undefined}
        onConnected={() => undefined}
        onBusy={() => undefined}
        ownApp={ownApp}
        window={win}
      />,
    );

  it("says OneCLI's OAuth app is used and links to the app's page", () => {
    step(ownAppLink("o1", [own("slack")], "slack"));
    expect(screen.getByText(/Uses OneCLI's OAuth app\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Use your own" })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps/slack",
    );
  });

  it("says the organization's own is used when it is", () => {
    step(ownAppLink("o1", [own("slack", SAVED)], "slack"));
    expect(
      screen.getByText(/Uses your organization's own OAuth app\./),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Change it" })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps/slack",
    );
  });

  it("is not drawn for a person with no way to that page", () => {
    step();
    expect(screen.queryByText(/OAuth app\./)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
  });

  it("is not drawn when the list of own apps does not hold the app", () => {
    step(ownAppLink("o1", [own("github")], "slack"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("stays while the connect window is open, so the person can set up their own app instead", async () => {
    const user = userEvent.setup();
    step(ownAppLink("o1", [own("slack")], "slack"), window);
    expect(
      screen.getByText(/Finish in the window that opened/),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Use your own" })).toBeVisible();
    expect(popup.open).not.toHaveBeenCalled();

    // A stop (the window was closed) keeps it, beside Try again.
    // Only what the step reads of a window: whether it is closed.
    const closed = { closed: true, focus: vi.fn() } as unknown as Window;
    cleanup();
    step(ownAppLink("o1", [own("slack")], "slack"), closed);
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Use your own" })).toBeVisible();
    popup.open.mockReturnValue(window);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("link", { name: "Use your own" })).toBeVisible();
    expect(popup.open).toHaveBeenCalledTimes(1);
  });
});
