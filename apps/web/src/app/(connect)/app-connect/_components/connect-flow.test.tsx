// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import {
  act,
  fireEvent,
  render as testingRender,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guideHref } from "@/lib/components/setup-guide-link";
import { queryKeysFor } from "@/lib/api/keys";
import { ConnectFlow } from "./connect-flow";

// Whether calls carry a bearer token is the build's answer: each case that
// needs the hosted one sets it.
const build = vi.hoisted(() => ({ bearerAuth: false }));
vi.mock("@private/browser-auth", () => ({
  get bearerAuth() {
    return build.bearerAuth;
  },
  pinnedOrigins: false,
}));

vi.mock("@/lib/api-fetch", () => ({
  API_ORIGIN: "http://api.test",
  getAuthToken: vi.fn().mockResolvedValue(null),
}));

const render = (ui: ReactElement) =>
  testingRender(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );

const baseApp = {
  id: "monday",
  name: "monday.com",
  icon: "/icons/monday.svg",
  connectionType: "oauth",
};

const note = {
  text: "Only an account admin can install OneCLI.",
  fallback: "Not an admin? Ask yours to install it first.",
  link: {
    url: "https://onecli.sh/docs/integrations/monday#not-an-admin",
    label: "How to get it installed",
  },
};

// Navigation is a real redirect, so the suite watches `window.location.href`
// assignments instead of letting jsdom try to follow them.
const fakeLocation = { href: "http://localhost/" };

describe("ConnectFlow ready screen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeLocation.href = "http://localhost/";
    vi.stubGlobal("location", fakeLocation);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const advance = async (ms: number) => {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
  };

  it("renders the connect note as separate lines with its docs link in a new tab", () => {
    render(<ConnectFlow app={{ ...baseApp, connectNote: note }} hasDefaults />);
    const paragraphs = screen.getByTestId("connect-note").querySelectorAll("p");
    expect(Array.from(paragraphs, (p) => p.textContent)).toEqual([
      note.text,
      note.fallback,
    ]);
    const link = screen.getByRole("link", { name: note.link.label });
    expect(link.getAttribute("href")).toBe(note.link.url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  // The note is a prerequisite the user must read, so it must not be
  // replaced by an automatic redirect three seconds later.
  it("does not auto-redirect or count down when a note is shown", async () => {
    render(<ConnectFlow app={{ ...baseApp, connectNote: note }} hasDefaults />);
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
    await advance(5000);
    expect(fakeLocation.href).toBe("http://localhost/");
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
  });

  // An OAuth app with an API-key alternate (Attio) never auto-redirects, so
  // it must not promise to: the label used to sit at "Auto-connecting in 3s"
  // forever because only the timer checked for the alternate.
  it("does not show a countdown that never runs for an API-key alternate", async () => {
    render(
      <ConnectFlow
        app={{
          ...baseApp,
          apiKeyFields: [{ name: "token", label: "Token", placeholder: "…" }],
        }}
        hasDefaults
      />,
    );
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
    await advance(5000);
    expect(fakeLocation.href).toBe("http://localhost/");
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
  });

  it("opens on the key form for a connection made with a pasted key", () => {
    const withKey = {
      ...baseApp,
      apiKeyFields: [{ name: "token", label: "Token", placeholder: "…" }],
    };
    const { unmount } = render(
      <ConnectFlow app={withKey} hasDefaults startWithApiKey />,
    );
    expect(screen.getByLabelText(/Token/)).toBeInTheDocument();
    unmount();
    // Not told so: the sign-in, with the key form one press away.
    render(<ConnectFlow app={withKey} hasDefaults />);
    expect(screen.queryByLabelText(/Token/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Use an API key instead" }),
    ).toBeInTheDocument();
  });

  it("ignores the key form for an app that has none", () => {
    render(<ConnectFlow app={baseApp} hasDefaults startWithApiKey />);
    expect(screen.queryByLabelText(/Token/)).toBeNull();
  });

  it("still auto-redirects a plain OAuth app after the countdown", async () => {
    render(<ConnectFlow app={baseApp} hasDefaults />);
    expect(screen.queryByTestId("connect-note")).toBeNull();
    expect(screen.getByText("Auto-connecting in 3s")).toBeTruthy();
    await advance(3500);
    expect(fakeLocation.href).toContain(
      "http://api.test/v1/apps/monday/authorize",
    );
    // A connect is for a vault or the organization, never for one session.
    expect(new URL(fakeLocation.href).searchParams.has("session_id")).toBe(
      false,
    );
  });

  const accessLevels = {
    label: "Access level",
    defaultValue: "workspace",
    options: [
      {
        value: "workspace",
        label: "Workspace access",
        description: "Acts for the whole workspace.",
      },
      { value: "user", label: "Personal access", description: "Acts as you." },
    ],
  };

  it("shows the access level picker defaulting to workspace access, without auto-redirecting", async () => {
    render(<ConnectFlow app={{ ...baseApp, accessLevels }} hasDefaults />);
    const group = screen.getByRole("radiogroup", { name: "Access level" });
    expect(
      screen.getByRole("radio", { name: "Workspace access" }),
    ).toBeChecked();
    // Both options explain themselves up front, so they can be compared.
    expect(group.textContent).toContain("Acts for the whole workspace.");
    expect(group.textContent).toContain("Acts as you.");
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
    await advance(5000);
    expect(fakeLocation.href).toBe("http://localhost/");
  });

  it("sends the chosen access level to authorize", async () => {
    render(<ConnectFlow app={{ ...baseApp, accessLevels }} hasDefaults />);
    await act(async () => {
      screen.getByRole("radio", { name: "Personal access" }).click();
    });
    expect(
      screen.getByRole("radio", { name: "Personal access" }),
    ).toBeChecked();
    await act(async () => {
      screen.getByRole("button", { name: /Connect to/ }).click();
    });
    expect(new URL(fakeLocation.href).searchParams.get("access_level")).toBe(
      "user",
    );
  });

  // A radio group is one Tab stop, and the arrow keys move between options.
  // (Radix selects on that move while the key is down, which jsdom's event
  // timing can't reproduce; the browser check covers the selection.)
  it("is one Tab stop whose arrow keys move between the options", async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    render(<ConnectFlow app={{ ...baseApp, accessLevels }} hasDefaults />);
    await user.tab(); // the setup guide is absent: the group is first
    expect(
      screen.getByRole("radio", { name: "Workspace access" }),
    ).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: "Personal access" }),
      ).toHaveFocus(),
    );
    await user.tab();
    expect(screen.getByRole("button", { name: /Connect to/ })).toHaveFocus();
  });

  it("omits the picker and the param for apps without access levels", async () => {
    render(<ConnectFlow app={baseApp} hasDefaults />);
    expect(screen.queryByRole("radiogroup")).toBeNull();
    await advance(3500);
    expect(new URL(fakeLocation.href).searchParams.has("access_level")).toBe(
      false,
    );
  });

  // The account the vault had was signed in again: its login is now the new
  // one, with what that sign-in gave.
  it("says what the same account's new sign-in left out, and adds it to that account", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectionId="conn-1"
        vaultId="v2"
        sameAccount
        missingPermissions={[
          { scope: "boards:write", name: "Boards", description: "Edit" },
        ]}
      />,
    );
    expect(screen.getByText("Boards")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add permissions" }));
    await advance(0);
    expect(new URL(fakeLocation.href).searchParams.get("connectionId")).toBe(
      "conn-1",
    );
  });

  it.each([
    { then: "closes the window", choose: false, told: 1 },
    { then: "goes on to choose another", choose: true, told: 0 },
  ])(
    "tells the dashboard about the same account only when the person $then",
    async ({ choose, told }) => {
      const postMessage = vi.fn();
      vi.stubGlobal("opener", { postMessage });
      try {
        render(
          <ConnectFlow
            app={baseApp}
            hasDefaults
            status="success"
            connectionId="conn-1"
            vaultId="v2"
            sameAccount
          />,
        );
        await advance(5000);
        expect(postMessage).not.toHaveBeenCalled();
        if (choose) {
          fireEvent.click(
            screen.getByRole("button", { name: "Choose a different account" }),
          );
          await advance(0);
          expect(
            new URL(fakeLocation.href).searchParams.has("connectionId"),
          ).toBe(false);
        }
        fireEvent(window, new Event("pagehide"));
        expect(postMessage).toHaveBeenCalledTimes(told);
      } finally {
        vi.stubGlobal("opener", null);
      }
    },
  );

  // The callback's partial-grant landing: the popup stays open to say what
  // wasn't given, and "Add permissions" signs in again on the same connection.
  it("keeps a partial grant open and retries on the same connection", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectionId="conn-1"
        vaultId="v2"
        missingPermissions={[
          { scope: "boards:write", name: "Boards", description: "Edit" },
        ]}
        allowedPermissions={[
          { scope: "docs:read", name: "Docs", description: "Read" },
        ]}
      />,
    );
    const notice = screen.getByRole("status");
    // What was allowed, then what is missing.
    expect(notice).toHaveTextContent(/^Allowed:DocsMissing:Boards$/);
    expect(screen.queryByRole("alert")).toBeNull();
    // Said once, as the heading: no "Done" over a second "connected" line.
    expect(
      screen.getByRole("heading", { name: "monday.com is connected" }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/connected/)).toHaveLength(1);
    expect(screen.queryByText("Done")).toBeNull();
    // The note says only what was not given. The two ways on are side by
    // side under it, not inside it.
    expect(notice.querySelector("button")).toBeNull();
    const add = screen.getByRole("button", { name: "Add permissions" });
    const go = screen.getByRole("button", { name: "Continue" });
    expect(add.parentElement).toBe(go.parentElement);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    await advance(5000);
    expect(fakeLocation.href).toBe("http://localhost/");

    await act(async () => {
      screen.getByRole("button", { name: "Add permissions" }).click();
    });
    const params = new URL(fakeLocation.href).searchParams;
    expect(params.get("connectionId")).toBe("conn-1");
    expect(params.get("_workspace")).toBe("v2");
  });

  const partialSignIn = (over: { vaultId?: string } = { vaultId: "v2" }) => (
    <ConnectFlow
      app={baseApp}
      hasDefaults
      status="success"
      connectionId="conn-1"
      settingsOrgId="o1"
      missingPermissions={[
        { scope: "boards:write", name: "Boards", description: "Edit" },
      ]}
      {...over}
    />
  );
  const press = (name: string) =>
    act(async () => screen.getByRole("button", { name }).click());

  // The browser closes only a window a script opened, so in an agent's tab
  // Continue has to lead somewhere.
  it("Continue ends an agent's tab on the done screen", async () => {
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(partialSignIn());
    await press("Continue");
    // Said once on the screen, by the heading. The line says it to a screen
    // reader, which is not told of a heading.
    expect(
      screen.getByRole("heading", { name: "monday.com is connected" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("monday.com is connected to your vault."),
    ).toHaveClass("sr-only");
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    await advance(5000);
    expect(close).not.toHaveBeenCalled();
  });

  it("Continue closes a popup at once", async () => {
    vi.stubGlobal("opener", { postMessage: vi.fn() });
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(partialSignIn());
    await advance(5000);
    expect(close).not.toHaveBeenCalled();
    await press("Continue");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("Continue says a tab can be closed when it cannot close it and knows no vault", async () => {
    vi.stubGlobal("close", vi.fn());
    render(partialSignIn({}));
    await press("Continue");
    await advance(300);
    expect(screen.getByText("You can close this tab.")).toBeInTheDocument();
  });

  // What the vault's page read before the sign-in is old as soon as the app
  // is connected, whether or not everything was allowed.
  it("a partial sign-in refreshes the link's vault too", () => {
    const client = new QueryClient();
    const key = queryKeysFor({ organizationId: "o1" }).v2.vaults.detail("v2");
    client.setQueryData(key, {});
    testingRender(
      <QueryClientProvider client={client}>
        {partialSignIn()}
      </QueryClientProvider>,
    );
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });

  // Zoom, monday.com, Attio, a GitHub App: the sign-in asks for nothing, so
  // signing in again gives the same. Only the way on is offered.
  it("offers no retry where signing in again cannot add what is missing", () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectionId="conn-1"
        vaultId="v2"
        retryAdds={false}
        missingPermissions={[
          { scope: "boards:write", name: "Write boards", description: "Edit" },
        ]}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      /^Missing:Write boards$/,
    );
    expect(
      screen.queryByRole("button", { name: "Add permissions" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Continue" }),
    ).toBeInTheDocument();
  });

  // Cancelled at the app: the callback names what the connect was for.
  it("tries a failed sign-in again for the same vault, account and session", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="error"
        errorMessage="access_denied"
        connectionId="conn-1"
        vaultId="v2"
        sessionId="ag1"
      />,
    );
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await advance(3500);
    const params = new URL(fakeLocation.href).searchParams;
    expect(Object.fromEntries(params)).toEqual({
      connectionId: "conn-1",
      _workspace: "v2",
      session: "ag1",
    });
  });

  // An agent's link opens this page as a tab of its own, which the browser
  // will not let a script close: it says what is done, and stays.
  it("ends a tab no window opened on the done screen, and stays", async () => {
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        vaultId="v2"
      />,
    );
    expect(
      screen.getByText("monday.com is connected to your vault."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("You can close this tab and tell your agent."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open the vault" }),
    ).toHaveAttribute("href", "/v/v2");
    await advance(5000);
    expect(close).not.toHaveBeenCalled();
    expect(fakeLocation.href).toBe("http://localhost/");
  });

  // The connect page's address names no organization, so its own keys are
  // not the ones the link's page read under. A same-tab connect (a key)
  // refreshes those, or going back would still say the app is missing.
  it("refreshes the link's vault and services, in the organization it named", () => {
    const client = new QueryClient();
    const o1 = queryKeysFor({ organizationId: "o1" }).v2;
    const seeded = {
      apps: o1.services.everyApp("v2"),
      vault: o1.vaults.detail("v2"),
      sessions: o1.agentSessions.list("v2", "live", "", null),
    };
    for (const key of Object.values(seeded)) client.setQueryData(key, []);
    testingRender(
      <QueryClientProvider client={client}>
        <ConnectFlow
          app={baseApp}
          hasDefaults
          status="success"
          connectedId="conn-1"
          vaultId="v2"
          settingsOrgId="o1"
        />
      </QueryClientProvider>,
    );
    const stale = (key: readonly unknown[]) =>
      client.getQueryState(key)?.isInvalidated;
    expect(stale(seeded.apps)).toBe(true);
    expect(stale(seeded.vault)).toBe(true);
    expect(stale(seeded.sessions)).toBe(false);
  });

  it("goes to the app's sign-in at once for a connect link, with no countdown", async () => {
    render(<ConnectFlow app={baseApp} hasDefaults vaultId="v2" startNow />);
    expect(screen.queryByText(/Auto-connecting/)).toBeNull();
    await advance(0);
    expect(fakeLocation.href).toContain(
      "http://api.test/v1/apps/monday/authorize",
    );
    expect(new URL(fakeLocation.href).searchParams.get("_workspace")).toBe(
      "v2",
    );
  });

  it("sends the session whose link it was through the app's sign-in", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        vaultId="v2"
        startNow
        sessionId="ag1"
      />,
    );
    await advance(0);
    expect(new URL(fakeLocation.href).searchParams.get("session")).toBe("ag1");
  });

  it("ends on what was connected, not on Done, while the session that asked waits", () => {
    const { unmount } = render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        vaultId="v2"
        sessionId="ag1"
      />,
    );
    expect(
      screen.getByRole("heading", { name: "monday.com is connected" }),
    ).toBeInTheDocument();
    unmount();
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        vaultId="v2"
      />,
    );
    expect(screen.getByRole("heading", { name: "Done" })).toBeInTheDocument();
  });

  it("still asks first on a connect link when the app has a choice", async () => {
    render(
      <ConnectFlow
        app={{ ...baseApp, connectNote: note }}
        hasDefaults
        vaultId="v2"
        startNow
      />,
    );
    await advance(5000);
    expect(fakeLocation.href).toBe("http://localhost/");
    expect(
      screen.getByRole("button", { name: "Connect to monday.com" }),
    ).toBeInTheDocument();
  });

  // The server draws this page with no way to know who opened the tab. The
  // address names the session, so it must not say the window will close.
  it("is the page that stays from its first paint, when a session asked", () => {
    const page = document.createElement("div");
    page.innerHTML = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <ConnectFlow
          app={baseApp}
          hasDefaults
          status="success"
          connectedId="conn-1"
          vaultId="v2"
          sessionId="ag1"
        />
      </QueryClientProvider>,
    );
    expect(page).not.toHaveTextContent(/window will close/);
    expect(page).toHaveTextContent("monday.com is connected to your vault.");
    // The offer's own shape, while the session is read.
    expect(page.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  // A person may leave a permission out. The app is connected all the same,
  // so the session that asked can still be given it.
  it("offers a partly granted app to the session that asked, beside Add permissions", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        connectionId="conn-1"
        vaultId="v2"
        sessionId="ag1"
        missingPermissions={[
          { scope: "boards:write", name: "Boards", description: "Edit" },
        ]}
      />,
    );
    expect(screen.getByText("Boards")).toBeInTheDocument();
    // The session's own button is the way on.
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    // The title says it is connected. The page does not show it again.
    expect(
      screen.getByText("monday.com is connected to your vault."),
    ).toHaveClass("sr-only");

    await act(async () => {
      screen.getByRole("button", { name: "Add permissions" }).click();
    });
    const params = new URL(fakeLocation.href).searchParams;
    expect(params.get("connectionId")).toBe("conn-1");
    expect(params.get("session")).toBe("ag1");
  });

  // Signed in again, or matched to one the vault had: no `connected`.
  it("never tells the window that opened it that an old account is new", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("opener", { postMessage });
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectionId="conn-old"
        vaultId="v2"
        sessionId="ag1"
      />,
    );
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "app-connected", provider: "monday", connectionId: undefined },
      window.location.origin,
    );
  });

  it("closes a popup and never navigates it", async () => {
    vi.stubGlobal("opener", { postMessage: vi.fn() });
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        vaultId="v2"
      />,
    );
    expect(
      screen.getByText("This window will close in 3s"),
    ).toBeInTheDocument();
    await advance(3000);
    await advance(300);
    expect(close).toHaveBeenCalled();
    expect(fakeLocation.href).toBe("http://localhost/");
  });

  // A chat can open the agent's link with a script. The tab then has an
  // opener, as the dashboard's own connect window has.
  it("stays open for the session that asked, whoever opened the tab", async () => {
    vi.stubGlobal("opener", { postMessage: vi.fn() });
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults
        status="success"
        connectedId="conn-1"
        vaultId="v2"
        sessionId="ag1"
      />,
    );
    await advance(5000);
    expect(close).not.toHaveBeenCalled();
    expect(screen.queryByText(/This window will close/)).toBeNull();
    expect(
      screen.getByText("monday.com is connected to your vault."),
    ).toBeInTheDocument();
  });

  it("links the setup guide on the ready screen", () => {
    render(
      <ConnectFlow
        app={{
          ...baseApp,
          setupGuideUrl: "https://onecli.sh/docs/integrations/monday",
        }}
        hasDefaults
      />,
    );
    const guide = screen.getByRole("link", {
      name: /Follow the monday\.com setup guide/,
    });
    expect(guide.getAttribute("href")).toBe(
      guideHref("https://onecli.sh/docs/integrations/monday"),
    );
  });
});

// When an app has no OneCLI client (own-app on Cloud, every OAuth app on open
// source), the user lands on "Configuration required". That is where they are
// stuck, so the guide must be right there.
describe("ConnectFlow configuration required", () => {
  it("shows the setup guide next to Configure credentials", () => {
    render(
      <ConnectFlow
        app={{
          ...baseApp,
          setupGuideUrl: "https://onecli.sh/docs/integrations/monday",
        }}
        hasDefaults={false}
      />,
    );
    expect(screen.getByText("Configuration required")).toBeTruthy();
    const guide = screen.getByRole("link", {
      name: /Follow the monday\.com setup guide/,
    });
    expect(guide.getAttribute("href")).toBe(
      guideHref("https://onecli.sh/docs/integrations/monday"),
    );
    expect(guide.getAttribute("target")).toBe("_blank");
  });

  it("shows no guide when the app has no docs page", () => {
    render(<ConnectFlow app={baseApp} hasDefaults={false} />);
    expect(screen.getByText("Configuration required")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /setup guide/ })).toBeNull();
  });
});

describe("ConnectFlow failed screen", () => {
  afterEach(() => {
    build.bearerAuth = false;
    vi.unstubAllGlobals();
  });

  const words = () => ({
    title: screen.getByText(/./, { selector: "p.font-medium" }).textContent,
    buttons: screen.getAllByRole("button").map((button) => button.textContent),
  });

  it("a cancelled first sign-in says the app was not connected, and offers to connect", () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorReason="cancelled"
        errorMessage="access_denied"
        vaultId="v1"
      />,
    );
    expect(words()).toEqual({
      title: "monday.com was not connected",
      buttons: ["Connect monday.com"],
    });
    expect(screen.getByText("The sign-in was not completed.")).toBeVisible();
    // The provider's own word is not shown for a cancel.
    expect(screen.queryByText(/access_denied/)).toBeNull();
  });

  it("a cancelled reconnect says nothing was changed, and offers to sign in again", () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorReason="cancelled"
        connectionId="conn-1"
        vaultId="v1"
      />,
    );
    expect(words()).toEqual({
      title: "Nothing was changed",
      buttons: ["Sign in again"],
    });
    expect(
      screen.getByText(
        "The sign-in was not completed. Your monday.com connection works as before.",
      ),
    ).toBeVisible();
  });

  it("any other failure shows its message, or a plain line when there is none", () => {
    const { unmount } = render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorMessage="The app refused the request."
        orgId="o1"
      />,
    );
    expect(words()).toEqual({
      title: "Could not connect monday.com",
      buttons: ["Try again"],
    });
    expect(screen.getByText("The app refused the request.")).toBeVisible();
    unmount();
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        orgId="o1"
      />,
    );
    expect(screen.getByText("Something went wrong.")).toBeVisible();
  });

  it("the button goes back to the ready screen", async () => {
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorReason="cancelled"
        vaultId="v1"
      />,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Connect monday.com" }),
    );
    expect(screen.queryByText("monday.com was not connected")).toBeNull();
    expect(screen.getByText("Configuration required")).toBeInTheDocument();
  });

  // The hosted API refuses a call that names no vault or organization, so
  // a retry from here could only fail again.
  it("with a bearer sign-in and no vault or organization, sends the person back instead of retrying", async () => {
    build.bearerAuth = true;
    const close = vi.fn();
    vi.stubGlobal("close", close);
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorReason="cancelled"
      />,
    );
    expect(words()).toEqual({
      title: "monday.com was not connected",
      buttons: ["Close"],
    });
    expect(screen.getByText("The sign-in was not completed.")).toBeVisible();
    expect(
      screen.getByText("Close this window and start again from OneCLI."),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("with a bearer sign-in that names its vault, the retry stays", () => {
    build.bearerAuth = true;
    render(
      <ConnectFlow
        app={baseApp}
        hasDefaults={false}
        status="error"
        errorReason="cancelled"
        vaultId="v1"
      />,
    );
    expect(words().buttons).toEqual(["Connect monday.com"]);
    expect(screen.queryByText(/start again from OneCLI/)).toBeNull();
  });

  it("a session cookie needs no vault named: the retry stays", () => {
    render(<ConnectFlow app={baseApp} hasDefaults={false} status="error" />);
    expect(words().buttons).toEqual(["Try again"]);
    expect(screen.queryByText(/start again from OneCLI/)).toBeNull();
  });
});
