// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApproveSession } from "@/lib/api/approve-link";
import type { V2Approval } from "@/lib/api/v2-approvals";

/**
 * The approve page against the calls it really makes: the client under it
 * is the real one, and only the wire is a stand-in. So a call that left
 * out its organization is seen here, though the page's address names none.
 */

interface Call {
  method: string;
  path: string;
  /** `X-Organization-Id` as the call itself named it. */
  organization: string | null;
  body: unknown;
}

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

// The page reads `?request=` in the browser, and moves to the next request
// in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(nav, "/approve/v1/s1"),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);

const { ApprovePage } = await import("./approve-page");
const {
  ANSWER_DONE,
  ANSWERED_LINE,
  COULD_NOT_CHECK,
  NO_LONGER_WAITING,
  NOT_AVAILABLE,
  NOTHING_WAITING,
  OPEN_IN_ONECLI,
  REQUEST_DETAILS,
  REQUEST_WAITING,
  SESSION_ENDED,
  VIEW_NEXT_REQUEST,
  newRequestShowsHere,
  nothingWaitingWords,
} = await import("./approve-words");
const { COULD_NOT_REACH, SENDING_NOW } =
  await import("@/lib/screens/activity/approval-standing");
const { ABOUT_TO_RUN_OUT } =
  await import("@/lib/screens/activity/time-left-words");
const { ONLY_A_PART, SHOW_ALL_TEXT } =
  await import("@/lib/screens/activity/request-text-words");
const { COULD_NOT_ANSWER } =
  await import("@/lib/screens/activity/approval-refusal");
const { APPROVE_THE_COMMAND, COMMAND_LABEL, COULD_NOT_KEEP } =
  await import("@/lib/screens/activity/command-words");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const refused = (status: number, code = "not_found", message = "no") =>
  json({ error: { code, message, details: [] } }, status);

const SESSION: ApproveSession = {
  id: "s1",
  vaultId: "v1",
  vault: { id: "v1", name: "Research", logoUrl: null, color: "navy" },
  name: "scout",
  kind: "claude",
  status: "live",
  startedBy: {
    via: "dashboard",
    person: "Ada Example",
    keyName: null,
    yourKey: null,
    identity: null,
    mcpApp: null,
  },
};

const inSeconds = (seconds: number) =>
  new Date(Date.now() + seconds * 1000).toISOString();

/** A held call of `scout`, `age` seconds old. */
const held = (
  id: string,
  age: number,
  over: Partial<V2Approval> = {},
): V2Approval => ({
  id,
  vaultId: "v1",
  sessionId: "s1",
  sessionName: "scout",
  app: null,
  serviceId: null,
  tool: null,
  command: null,
  commandOnly: false,
  commandReadsOnly: false,
  request: {
    method: "POST",
    host: "api.stripe.com",
    path: `/v1/refunds/${id}`,
    action: "Create refund",
    details: [],
  },
  createdAt: inSeconds(-age),
  expiresAt: inSeconds(180 - age),
  kept: true,
  state: "waiting",
  sendFailure: null,
  status: "pending",
  ...over,
});

/** What the API holds. The person is in `o1` and `o2`: the vault is in
 *  `o2`, which is not the one their sign-in names. */
const world = {
  organizations: ["o1", "o2"],
  vaultOrganization: "o2" as string | null,
  session: SESSION as ApproveSession | null,
  waiting: [] as V2Approval[],
  /** The apps of the catalogue. */
  apps: [] as { id: string; name: string; icon: string; darkIcon: null }[],
  /** The list's answer when it is not the rows. */
  listAnswer: null as (() => Response) | null,
  /** The answer to a decision. Unset: 200, and the request leaves. */
  decide: null as ((id: string) => Promise<Response> | Response) | null,
};

const calls: Call[] = [];

const answerOf = async (path: string, init?: RequestInit) => {
  const method = init?.method ?? "GET";
  const organization = new Headers(init?.headers).get("X-Organization-Id");
  const url = new URL(path, "http://api.test");
  calls.push({
    method,
    path,
    organization,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  });
  if (url.pathname === "/v2/me")
    return json({
      user: { id: "u1", email: "u1@example.com", name: null },
      organizations: world.organizations.map((id) => ({ id, name: id })),
      activeOrganizationId: null,
    });
  // Everything else is an organization's: one that does not hold the
  // vault answers "no such thing".
  if (organization !== world.vaultOrganization) return refused(404);
  if (url.pathname === "/v2/vaults/v1") return json({ id: "v1" });
  if (url.pathname === "/v2/agent-sessions/s1")
    return world.session ? json(world.session) : refused(404);
  if (url.pathname === "/v2/apps")
    return json({ data: world.apps, nextCursor: null });
  if (url.pathname === "/v2/approvals" && method === "GET") {
    if (world.listAnswer) return world.listAnswer();
    return json({ data: world.waiting, nextCursor: null, truncated: false });
  }
  const decided = url.pathname.match(/^\/v2\/approvals\/([^/]+)$/);
  if (decided?.[1] && method === "PATCH") {
    const id = decodeURIComponent(decided[1]);
    if (world.decide) return world.decide(id);
    world.waiting = world.waiting.filter((row) => row.id !== id);
    return json({ id, vaultId: "v1", status: "approved" });
  }
  return refused(404);
};

const made = (method: string, pathname: string) =>
  calls.filter(
    (call) =>
      call.method === method &&
      new URL(call.path, "http://api.test").pathname === pathname,
  );
const listReads = () => made("GET", "/v2/approvals").length;

const renderPage = (vaultId = "v1", sessionId = "s1", requestId?: string) => {
  window.history.replaceState(null, "", `/approve/${vaultId}/${sessionId}`);
  nav.start(requestId === undefined ? "" : `?request=${requestId}`);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(<ApprovePage vaultId={vaultId} sessionId={sessionId} />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  return queryClient;
};

/** The tab shows again: the page looks at once. */
const lookAgain = () => {
  window.dispatchEvent(new Event("visibilitychange"));
};

const card = () => screen.findByRole("region", { name: "The request" });
const button = (name: string) => screen.getByRole("button", { name });
const heading = () => screen.getByRole("heading", { level: 1 }).textContent;

/** Lets the first second of the card on screen pass, on the tests' own
 *  clock: its buttons are off until then, and on after it. */
const readable = async () => {
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(button("Approve")).toBeEnabled();
  expect(button("Deny")).toBeEnabled();
};

/** Presses both buttons of the card on screen. */
const pressBoth = () => {
  fireEvent.click(button("Approve"));
  fireEvent.click(button("Deny"));
};

beforeEach(() => {
  calls.length = 0;
  world.organizations = ["o1", "o2"];
  world.vaultOrganization = "o2";
  world.session = SESSION;
  world.waiting = [];
  world.apps = [];
  world.listAnswer = null;
  world.decide = null;
  apiFetch.mockReset();
  apiFetch.mockImplementation(answerOf);
  // Every card keeps its buttons off for a second: the tests pass it on
  // a clock of their own (`readable`), not by waiting.
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  cleanup();
  nav.reset();
  vi.useRealTimers();
});

describe("a request waits", () => {
  it("shows the oldest request of this session: who asks, what it does, the request in full, its details and its time left", async () => {
    world.waiting = [
      held("newer", 5, {
        request: {
          method: "GET",
          host: "api.stripe.com",
          path: "/v1/charges",
          action: "List charges",
          details: [],
        },
      }),
      held("older", 19, {
        request: {
          method: "POST",
          // As the gateway names a call it holds: with the port it was
          // asked for. The card leaves the default one out.
          host: "api.stripe.com:443",
          path: "/v1/refunds/re_3PabcDEFghiJKLmnoPQRstuVWXyz0123456789/with/a/long/tail",
          action: "Create refund",
          details: [
            { label: "Amount", text: "42.00 USD" },
            { label: "Reason", text: "requested_by_customer" },
          ],
        },
      }),
      // Another session's, older than both, on the same vault.
      held("theirs", 60, {
        sessionId: "s2",
        sessionName: "other",
        request: {
          method: "DELETE",
          host: "api.github.com",
          path: "/repos/acme/site",
          action: "Delete repository",
          details: [{ label: "Repository", text: "acme/site" }],
        },
      }),
    ];
    renderPage();
    const request = within(await card());
    // One more of this session. The other session's is not counted.
    expect(heading()).toBe("Request 1 of 2");

    // Who asks, as the agent's own claim, who started it (the server's
    // word), and the vault.
    expect(request.getByText("scout").parentElement?.textContent).toBe(
      "Says it is scout · Started by Ada Example · Research",
    );
    // What it wants to do is the card's main line.
    expect(request.getByRole("heading", { level: 2 }).textContent).toBe(
      "Create refund",
    );
    // Where it goes: no app of the catalogue is known for it, so its host.
    expect(request.getByText("api.stripe.com")).toBeTruthy();
    // The request itself, whole, in a line that wraps. It is open, since no
    // known app's name says more.
    const line = request.getByText(/api\.stripe\.com\/v1/);
    expect(line.textContent).toBe(
      "POST api.stripe.com/v1/refunds/re_3PabcDEFghiJKLmnoPQRstuVWXyz0123456789/with/a/long/tail",
    );
    expect(line.className).toContain("break-all");
    expect(line.className).not.toContain("truncate");
    expect(line.hasAttribute("title")).toBe(false);
    // Its rows.
    expect(request.getByText("Amount")).toBeTruthy();
    expect(request.getByText("42.00 USD")).toBeTruthy();
    expect(request.getByText("Reason")).toBeTruthy();
    expect(request.getByText("requested_by_customer")).toBeTruthy();
    // What was sent is read as it was sent: a browser that translates the
    // page leaves the session's name, the request and each value alone.
    // The labels and the page's own words are still translated.
    for (const sent of [
      request.getByText("scout"),
      line,
      request.getByText("42.00 USD"),
      request.getByText("requested_by_customer"),
    ])
      expect(sent.closest('[translate="no"]'), sent.textContent).not.toBeNull();
    for (const words of [
      request.getByText("Amount"),
      request.getByText(/Started by/),
    ])
      expect(words.closest('[translate="no"]'), words.textContent).toBeNull();
    // 180 seconds from when it was held, 19 seconds ago.
    expect(request.getByText("2 min left")).toBeTruthy();

    // Nothing of the other session's request, anywhere.
    expect(screen.queryByText("Delete repository")).toBeNull();
    expect(screen.queryByText(/api\.github\.com/)).toBeNull();
    expect(screen.queryByText("other")).toBeNull();
    // And only the one request, not the next.
    expect(screen.queryByText("List charges")).toBeNull();
    // Approve is the main button, and there is no Always allow.
    expect(button("Approve").getAttribute("data-variant")).toBe("default");
    expect(button("Deny").getAttribute("data-variant")).toBe("outline");
    expect(screen.queryByRole("button", { name: /always/i })).toBeNull();
  });

  describe("in an app of the catalogue", () => {
    const BODY = [
      "## Why",
      "People sign up and we cannot see where they stop.",
      "",
      "| Event | When |",
      "|---|---|",
      "| `signup_completed` | An account is made |",
      "",
      "- [ ] Send them from the server",
      "- [ ] See [the plan](https://evil.example/plan)",
      "- [ ] No names",
      "- [ ] No key values",
      "- [ ] Keep `injection` as it is",
    ].join("\n");
    const TITLE = "Add signup events";

    beforeEach(() => {
      world.apps = [
        {
          id: "github",
          name: "GitHub",
          icon: "/icons/github.svg",
          darkIcon: null,
        },
      ];
      world.waiting = [
        held("issue", 5, {
          app: "github",
          request: {
            method: "POST",
            host: "api.github.com:443",
            path: "/repos/acme/web/issues",
            action: `Create issue ${TITLE}`,
            details: [
              { label: "Endpoint", text: "/repos/acme/web/issues" },
              { label: "Repository", text: "acme/web" },
              { label: "Repo", text: "acme" },
              { label: "Body", text: BODY },
              { label: "Labels", text: "enhancement" },
              { label: "Title", text: TITLE },
            ],
          },
        }),
      ];
    });

    it("says each fact once: the app's mark, what it does, where, the title and the rows left", async () => {
      renderPage();
      const request = within(await card());
      expect(await request.findByRole("img", { name: "GitHub" })).toBeTruthy();
      expect(request.getByRole("heading", { level: 2 }).textContent).toBe(
        "Create issue",
      );
      expect(request.getByText("acme/web")).toBeTruthy();
      expect(request.getByText(TITLE)).toBeTruthy();
      expect(
        request.getAllByRole("term").map((term) => term.textContent),
      ).toEqual(["Body", "Labels"]);
      // The catalogue is asked for in the vault's organization.
      expect(made("GET", "/v2/apps").map((call) => call.organization)).toEqual([
        "o2",
      ]);
    });

    it("says so under a title the gateway cut (control: a whole title has no such line)", async () => {
      renderPage();
      const whole = within(await card());
      expect(whole.getByText(TITLE)).toBeTruthy();
      expect(whole.queryByText(ONLY_A_PART)).toBeNull();
      cleanup();

      // As the gateway cuts a value: 240 characters, the last one "…".
      const cut = `${"x".repeat(239)}…`;
      const [issue] = world.waiting;
      if (!issue) throw new Error("no request");
      world.waiting = [
        {
          ...issue,
          request: {
            ...issue.request,
            action: `Create issue ${"x".repeat(79)}…`,
            details: [{ label: "Title", text: cut }],
          },
        },
      ];
      renderPage();
      const request = within(await card());
      expect(request.getByText(cut)).toBeTruthy();
      expect(request.getByText(ONLY_A_PART)).toBeTruthy();
      // The title is said once: no row repeats it.
      expect(request.queryAllByRole("term")).toEqual([]);
    });

    it("folds the request's own line under its words, and opens it whole", async () => {
      renderPage();
      const request = within(await card());
      await request.findByRole("img", { name: "GitHub" });
      expect(request.queryByText(/api\.github\.com/)).toBeNull();
      const details = button(REQUEST_DETAILS);
      expect(details.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(details);
      expect(request.getByText(/api\.github\.com/).textContent).toBe(
        "POST api.github.com/repos/acme/web/issues",
      );
    });

    it("shows a long text as the app will, folded under a button, with no link of the agent's", async () => {
      renderPage();
      const request = within(await card());
      expect(request.getByText("Why").textContent).toBe("Why");
      expect(request.getByRole("columnheader", { name: "Event" })).toBeTruthy();
      expect(
        request.getByText("See [the plan](https://evil.example/plan)"),
      ).toBeTruthy();
      expect(document.querySelector("a[href*='evil.example']")).toBeNull();
      const show = button(SHOW_ALL_TEXT);
      expect(show.getAttribute("aria-expanded")).toBe("false");
      // Opening it answers nothing, and is not held back with the answers.
      expect(show).toBeEnabled();
      fireEvent.click(show);
      expect(screen.queryByRole("button", { name: SHOW_ALL_TEXT })).toBeNull();
      expect(made("PATCH", "/v2/approvals/issue")).toEqual([]);
    });

    it("a request whose words name nothing it is on shows its own line open", async () => {
      // As the gateway writes a Slack message: its action is no more than
      // the method, and only the path says what it does.
      world.apps = [
        {
          id: "slack",
          name: "Slack",
          icon: "/icons/slack.svg",
          darkIcon: null,
        },
      ];
      world.waiting = [
        held("message", 5, {
          app: "slack",
          request: {
            method: "POST",
            host: "slack.com:443",
            path: "/api/chat.postMessage",
            action: "POST request",
            details: [
              { label: "Endpoint", text: "/api/chat.postMessage" },
              { label: "Channel", text: "C0123EXAMPLE" },
              { label: "Text", text: "Hello team" },
            ],
          },
        }),
      ];
      renderPage();
      const request = within(await card());
      await request.findByRole("img", { name: "Slack" });
      expect(button(REQUEST_DETAILS)).toHaveAttribute("aria-expanded", "true");
      expect(request.getByText(/chat\.postMessage/)).toHaveTextContent(
        "POST slack.com/api/chat.postMessage",
      );
    });

    it("a request with no words of the API's shows its own line open, in a known app too", async () => {
      world.waiting = world.waiting.map((row) => ({
        ...row,
        request: { ...row.request, action: null, details: [] },
      }));
      renderPage();
      const request = within(await card());
      await request.findByRole("img", { name: "GitHub" });
      expect(request.getByText("GitHub")).toBeTruthy();
      expect(
        request.getByText(/api\.github\.com\/repos\/acme\/web\/issues/),
      ).toBeTruthy();
    });
  });

  it("opens on the request its address names, then the oldest, and counts them", async () => {
    world.waiting = [held("newest", 5), held("asked", 20), held("oldest", 40)];
    renderPage("v1", "s1", "asked");
    await card();
    expect(heading()).toBe("Request 1 of 3");
    expect(
      screen.getByText("/v1/refunds/asked", { exact: false }),
    ).toBeTruthy();

    await readable();
    fireEvent.click(button("Approve"));
    await screen.findByText(ANSWERED_LINE.approved);
    expect(made("PATCH", "/v2/approvals/asked")).toHaveLength(1);
    expect(heading()).toBe("Request 2 of 3");
    expect(
      screen.getByText("/v1/refunds/oldest", { exact: false }),
    ).toBeTruthy();
  });

  it("a stale request link offers the oldest in this session without putting it up for approval", async () => {
    world.waiting = [
      held("newer", 5),
      held("older", 20),
      held("gone", 50, { sessionId: "s2" }),
    ];
    renderPage("v1", "s1", "gone");
    expect(
      await screen.findByRole("heading", {
        name: "This request is no longer waiting",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "The request" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(
      screen.getByRole("link", { name: "View next request" }),
    ).toHaveAttribute("href", "/approve/v1/s1?request=older");
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("the next request shows on the click, with nothing loaded for it", async () => {
    world.waiting = [held("newer", 5), held("older", 20)];
    renderPage("v1", "s1", "gone");
    const next = await screen.findByRole("link", { name: VIEW_NEXT_REQUEST });
    const before = calls.length;
    fireEvent.click(next);
    // At once: no wait between the click and the card.
    const request = within(screen.getByRole("region", { name: "The request" }));
    expect(
      request.getByText("/v1/refunds/older", { exact: false }),
    ).toBeVisible();
    expect(heading()).toBe("Request 1 of 2");
    expect(nav.shallow.push).toHaveBeenCalledExactlyOnceWith(
      "/approve/v1/s1?request=older",
    );
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(calls).toHaveLength(before);
    // The click that opened it does not answer it.
    pressBoth();
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("a link with an empty request starts on the oldest, as one with none", async () => {
    world.waiting = [held("newer", 5), held("older", 20)];
    renderPage("v1", "s1", "");
    const request = within(await card());
    expect(
      request.getByText("/v1/refunds/older", { exact: false }),
    ).toBeVisible();
  });

  it("keeps a stale request link on the notice through polls until that request appears", async () => {
    world.waiting = [];
    renderPage("v1", "s1", "asked");
    expect(
      await screen.findByRole("link", { name: OPEN_IN_ONECLI }),
    ).toHaveAttribute("href", "/o/o2/v/v1/sessions?open=s1");
    expect(heading()).toBe("This request is no longer waiting");

    world.waiting = [held("other", 20)];
    lookAgain();
    expect(
      await screen.findByRole("link", { name: "View next request" }),
    ).toHaveAttribute("href", "/approve/v1/s1?request=other");
    expect(screen.queryByRole("button")).toBeNull();

    world.waiting.push(held("asked", 1));
    lookAgain();
    const request = within(await card());
    expect(
      request.getByText("/v1/refunds/asked", { exact: false }),
    ).toBeVisible();
    expect(heading()).toBe("Request 1 of 2");
    expect(button("Approve")).toBeDisabled();
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("says plainly what a request does when the API has no words for it, and counts nothing after the only one", async () => {
    world.waiting = [
      held("a", 1, {
        request: {
          method: "PUT",
          host: "example.com",
          path: "/things/1",
          action: null,
          details: [],
        },
      }),
    ];
    renderPage();
    const request = within(await card());
    expect(request.getByRole("heading", { level: 2 }).textContent).toBe(
      "Send a request",
    );
    expect(heading()).toBe(REQUEST_WAITING);
    expect(document.querySelector("dl")).toBeNull();
  });

  it("draws the agent's own words as text, never as markup or a link", async () => {
    world.session = {
      ...SESSION,
      name: '<img src=x onerror="alert(1)">',
      kind: "javascript:alert(1)",
    };
    world.waiting = [
      held("a", 1, {
        request: {
          method: "GET",
          host: "example.com",
          path: "/<script>x</script>",
          action: "<a href='https://evil.test'>Pay</a>",
          details: [{ label: "<b>To</b>", text: "<img src=y>" }],
        },
      }),
    ];
    renderPage();
    const request = within(await card());
    expect(request.getByText('<img src=x onerror="alert(1)">')).toBeTruthy();
    expect(request.getByText("<img src=y>")).toBeTruthy();
    expect(document.querySelector("img[src='x'], img[src='y']")).toBeNull();
    expect(document.querySelector("img[src^='javascript']")).toBeNull();
    expect(document.querySelector("a[href*='evil.test']")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
  });

  it("reads at a phone's width: the buttons share the width, 44 px high, and long words wrap", async () => {
    world.session = { ...SESSION, name: "n".repeat(64) };
    world.waiting = [
      held("a", 1, {
        request: {
          method: "POST",
          host: "h.example.com",
          path: `/${"p".repeat(300)}`,
          action: "a".repeat(120),
          details: [{ label: "l".repeat(80), text: "t".repeat(400) }],
        },
      }),
    ];
    renderPage();
    const request = within(await card());
    const answers = button("Approve").parentElement;
    // Side by side and equally wide at any width.
    expect(answers?.className).toContain("grid-cols-2");
    expect([...(answers?.children ?? [])].map((el) => el.textContent)).toEqual([
      "Deny",
      "Approve",
    ]);
    for (const name of ["Approve", "Deny"])
      expect(button(name).className).toContain("pointer-coarse:min-h-11");
    // At the bottom of the screen while a long request scrolls above them.
    expect(answers?.closest(".sticky.bottom-0")).not.toBeNull();
    // Every text an agent can make long breaks inside the card.
    for (const words of [
      "n".repeat(64),
      "a".repeat(120),
      "l".repeat(80),
      "t".repeat(400),
    ])
      // The name sits in a part of its line: the line is what wraps.
      expect(request.getByText(words).closest(".wrap-anywhere")).not.toBeNull();
    expect(request.getByText(/h\.example\.com.p{300}$/).className).toContain(
      "break-all",
    );
    // Nothing on the page is cut to one line or given a fixed width.
    const page = screen.getByRole("main");
    expect(page.className).toContain("max-w-lg");
    expect(page.className).toContain("min-w-0");
    // (The buttons hold two fixed words each, and keep them on one line.)
    for (const el of page.querySelectorAll("*:not(button)")) {
      const classes = el.getAttribute("class") ?? "";
      expect(classes).not.toMatch(
        /\b(truncate|whitespace-nowrap|min-w-\[|w-\[)/,
      );
    }
  });
});

describe("the answer", () => {
  it("Approve sends that request's id with its vault, in the vault's organization, then shows the next one, then the done state", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    await readable();
    expect(
      screen.getByText("/v1/refunds/first", { exact: false }),
    ).toBeTruthy();
    fireEvent.click(button("Approve"));

    // The next request, at once, under what just happened.
    expect(await screen.findByText(ANSWERED_LINE.approved)).toBeTruthy();
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    expect(
      screen.queryByText("/v1/refunds/first", { exact: false }),
    ).toBeNull();
    expect(heading()).toBe("Request 2 of 2");
    expect(made("PATCH", "/v2/approvals/first")).toEqual([
      {
        method: "PATCH",
        path: "/v2/approvals/first",
        organization: "o2",
        body: { decision: "approve", vault: "v1" },
      },
    ]);

    await readable();
    fireEvent.click(button("Approve"));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.approved.title,
      }),
    ).toBeTruthy();
    expect(screen.getByText(ANSWER_DONE.approved.words)).toBeTruthy();
    expect(screen.getByText(newRequestShowsHere("scout"))).toBeTruthy();
    expect(
      screen.getByRole("link", { name: OPEN_IN_ONECLI }).getAttribute("href"),
    ).toBe("/o/o2/v/v1/sessions?open=s1");
    expect(screen.queryByRole("region", { name: "The request" })).toBeNull();
    expect(made("PATCH", "/v2/approvals/second")[0]?.body).toEqual({
      decision: "approve",
      vault: "v1",
    });
  });

  it("marks the organization's own approvals and Activity old, so the dashboard opened from here says what came of it", async () => {
    world.waiting = [held("first", 30)];
    const queryClient = renderPage();
    // What the dashboard's bell and Activity of each organization hold.
    const bell = (org: string) => ["v2", org, "approvals", "list", null];
    const activity = (org: string) => ["v2", org, "activity", "list", "v1"];
    for (const org of ["o1", "o2"]) {
      queryClient.setQueryData(bell(org), { data: [] });
      queryClient.setQueryData(activity(org), { data: [] });
    }
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    const old = (key: unknown[]) =>
      queryClient.getQueryState(key)?.isInvalidated;
    expect([old(bell("o2")), old(activity("o2"))]).toEqual([true, true]);
    // Another organization's are not this answer's.
    expect([old(bell("o1")), old(activity("o1"))]).toEqual([false, false]);
  });

  it("after each answer the keyboard lands on what it says, not back on the page", async () => {
    // Two siblings with one key draw twice in a production build: React
    // only warns of it here, so the warning is the failure.
    const errors = vi.spyOn(console, "error");
    world.waiting = [held("first", 30), held("second", 20), held("third", 10)];
    renderPage();
    await card();
    await readable();
    button("Approve").focus();
    fireEvent.click(button("Approve"));
    const approved = await screen.findByText(ANSWERED_LINE.approved);
    expect(document.activeElement).toBe(approved);

    await readable();
    fireEvent.click(button("Deny"));
    const denied = await screen.findByText(ANSWERED_LINE.denied);
    expect(
      screen.getByText("/v1/refunds/third", { exact: false }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(denied);

    await readable();
    fireEvent.click(button("Approve"));
    const done = await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    expect(document.activeElement?.contains(done)).toBe(true);
    expect(
      errors.mock.calls.filter((call) => String(call[0]).includes("same key")),
    ).toEqual([]);
    errors.mockRestore();
  });

  it("Deny the same way, with its own done state", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Deny"));
    expect(await screen.findByText(ANSWERED_LINE.denied)).toBeTruthy();
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    expect(made("PATCH", "/v2/approvals/first")).toEqual([
      {
        method: "PATCH",
        path: "/v2/approvals/first",
        organization: "o2",
        body: { decision: "deny", vault: "v1" },
      },
    ]);

    await readable();
    fireEvent.click(button("Deny"));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.denied.title,
      }),
    ).toBeTruthy();
    expect(screen.getByText(ANSWER_DONE.denied.words)).toBeTruthy();
    expect(screen.getByText(newRequestShowsHere("scout"))).toBeTruthy();
    expect(screen.getByRole("link", { name: OPEN_IN_ONECLI })).toBeTruthy();
  });

  it("keeps an answered request off the card even when a read still lists it", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    // The gateway has not let go of it yet when the list is read again.
    world.decide = (id) => json({ id, vaultId: "v1", status: "approved" });
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    expect(await screen.findByText(ANSWERED_LINE.approved)).toBeTruthy();
    lookAgain();
    await waitFor(() => expect(listReads()).toBeGreaterThan(2));
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    expect(
      screen.queryByText("/v1/refunds/first", { exact: false }),
    ).toBeNull();
    expect(screen.queryByText(/more waiting/)).toBeNull();
  });

  it("a request that was approved and is being sent has no buttons, and says it is on its way", async () => {
    world.waiting = [held("first", 30, { state: "sending" })];
    renderPage();
    const region = await card();
    expect(region.textContent).toContain(SENDING_NOW);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    expect(region.textContent).not.toContain(COULD_NOT_REACH);
  });

  it("a request whose last approval could not reach the service says so, and Approve tries again", async () => {
    world.waiting = [held("first", 30, { sendFailure: "unreachable" })];
    renderPage();
    const region = await card();
    expect(region.textContent).toContain(COULD_NOT_REACH);
    await readable();
    fireEvent.click(button("Approve"));
    await waitFor(() =>
      expect(made("PATCH", "/v2/approvals/first")).toHaveLength(1),
    );
  });

  it("a request approved here that could not be sent comes back on the card, with nothing said of an approval", async () => {
    world.waiting = [held("first", 30)];
    // Approved, then on its way: the gateway still lists it.
    world.decide = (id) => {
      world.waiting = [held("first", 30, { state: "sending" })];
      return json({ id, vaultId: "v1", status: "approved" });
    };
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.approved.title,
      }),
    ).toBeTruthy();
    // While it is sent it stays off the card.
    const reads = listReads();
    lookAgain();
    await waitFor(() => expect(listReads()).toBeGreaterThan(reads));
    expect(screen.queryByRole("region", { name: "The request" })).toBeNull();
    // The send found no service: the request waits again.
    world.waiting = [held("first", 30, { sendFailure: "unreachable" })];
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    const region = await card();
    expect(region.textContent).toContain(COULD_NOT_REACH);
    expect(screen.queryByText(ANSWERED_LINE.approved)).toBeNull();
    expect(heading()).toBe(REQUEST_WAITING);
    await readable();
  });

  it("while an answer is on its way both buttons are disabled, and the pressed one says so", async () => {
    world.waiting = [held("first", 30)];
    let release: (answer: Response) => void = () => {};
    world.decide = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    const approving = await screen.findByRole("button", { name: "Approving…" });
    expect(approving).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    // A second press sends nothing.
    fireEvent.click(approving);
    fireEvent.click(button("Deny"));
    expect(made("PATCH", "/v2/approvals/first")).toHaveLength(1);

    world.waiting = [];
    await act(async () => {
      release(json({ id: "first", vaultId: "v1", status: "approved" }));
    });
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.approved.title,
      }),
    ).toBeTruthy();
  });

  it("Deny on its way says Denying", async () => {
    world.waiting = [held("first", 30)];
    world.decide = () => new Promise<Response>(() => {});
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Deny"));
    expect(
      await screen.findByRole("button", { name: "Denying…" }),
    ).toBeDisabled();
    expect(button("Approve")).toBeDisabled();
  });

  it.each([
    [403, "forbidden", "You cannot use this vault.", COULD_NOT_ANSWER],
    [409, "conflict", "The agent session is over.", COULD_NOT_ANSWER],
    [422, "validation", "Not valid.", COULD_NOT_ANSWER],
    // The gateway's own sentence is shown as it is.
    [
      503,
      "unavailable",
      "The gateway did not answer. Try again.",
      "The gateway did not answer. Try again.",
    ],
  ])(
    "an answer refused with %i says why on the card, and the buttons work again",
    async (status, code, message, words) => {
      world.waiting = [held("first", 30)];
      world.decide = () => refused(status, code, message);
      renderPage();
      const request = within(await card());
      await readable();
      fireEvent.click(button("Approve"));
      expect((await request.findByRole("alert")).textContent).toBe(words);
      expect(button("Approve")).toBeEnabled();
      expect(button("Deny")).toBeEnabled();
      // The request is still the one on the card, and no answer is claimed.
      expect(
        screen.getByText("/v1/refunds/first", { exact: false }),
      ).toBeTruthy();
      expect(screen.queryByText(ANSWERED_LINE.approved)).toBeNull();

      world.decide = null;
      fireEvent.click(button("Deny"));
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: ANSWER_DONE.denied.title,
        }),
      ).toBeTruthy();
      expect(made("PATCH", "/v2/approvals/first")).toHaveLength(2);
    },
  );
});

describe("the organization of every call", () => {
  it("is the vault's, though the page's address names none", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    lookAgain();
    await waitFor(() => expect(listReads()).toBeGreaterThan(2));

    expect(window.location.pathname).toBe("/approve/v1/s1");
    // The lookup asks who the person is with no organization, then asks
    // for the vault in each of theirs until one holds it.
    expect(calls.slice(0, 3)).toEqual([
      { method: "GET", path: "/v2/me", organization: "", body: undefined },
      {
        method: "GET",
        path: "/v2/vaults/v1",
        organization: "o1",
        body: undefined,
      },
      {
        method: "GET",
        path: "/v2/vaults/v1",
        organization: "o2",
        body: undefined,
      },
    ]);
    // Every call after it names the vault's organization itself.
    const after = calls.slice(3);
    expect(after.length).toBeGreaterThan(3);
    expect(after.map((call) => call.organization)).toEqual(
      after.map(() => "o2"),
    );
    expect(new Set(after.map((call) => `${call.method} ${call.path}`))).toEqual(
      new Set([
        "GET /v2/agent-sessions/s1",
        "GET /v2/approvals?vault=v1",
        "PATCH /v2/approvals/first",
      ]),
    );
  });
});

describe("nothing waits", () => {
  it("says so with the session's name, and offers the way into the dashboard", async () => {
    // Another session's request on the vault is not this page's.
    world.waiting = [held("theirs", 5, { sessionId: "s2" })];
    renderPage();
    expect(
      await screen.findByRole("heading", { level: 1, name: NOTHING_WAITING }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(
      "scout has no requests waiting for you. New ones appear here. A request that runs out before you answer is not sent, so ask the agent to try again.",
    );
    expect(screen.getByRole("status").textContent).toBe(
      nothingWaitingWords("scout"),
    );
    expect(
      screen.getByRole("link", { name: OPEN_IN_ONECLI }).getAttribute("href"),
    ).toBe("/o/o2/v/v1/sessions?open=s1");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("region", { name: "The request" })).toBeNull();
  });

  it("a request that arrives while the page is open shows without a reload", async () => {
    renderPage();
    await screen.findByRole("heading", { level: 1, name: NOTHING_WAITING });
    world.waiting = [held("late", 1)];
    lookAgain();
    const request = within(await card());
    expect(
      request.getByText("/v1/refunds/late", { exact: false }),
    ).toBeTruthy();
    expect(heading()).toBe(REQUEST_WAITING);
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
  });

  it("the card comes back after the done state, with no word left of the earlier answer", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Deny"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.denied.title,
    });
    world.waiting = [held("late", 1)];
    lookAgain();
    await card();
    expect(screen.getByText("/v1/refunds/late", { exact: false })).toBeTruthy();
    expect(screen.queryByText(ANSWERED_LINE.denied)).toBeNull();
    expect(screen.queryByText(ANSWER_DONE.denied.title)).toBeNull();
  });
});

describe("how often the page looks", () => {
  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
    window.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
  });

  it("every 3 seconds while the tab shows, not while it is hidden, and at once when it shows again", async () => {
    renderPage();
    await screen.findByRole("heading", { level: 1, name: NOTHING_WAITING });
    expect(listReads()).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(2_900));
    expect(listReads()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(listReads()).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(listReads()).toBe(3);

    await act(async () => setVisibility("hidden"));
    const hiddenAt = listReads();
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(listReads()).toBe(hiddenAt);

    world.waiting = [held("late", 1)];
    await act(async () => setVisibility("visible"));
    await card();
    expect(listReads()).toBe(hiddenAt + 1);
  });
});

describe("a request that goes away", () => {
  it("unanswered: a line says so, over the next request", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    world.waiting = [held("second", 10)];
    lookAgain();
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
    expect(NO_LONGER_WAITING).toBe(
      "That request is no longer waiting. It ran out, or someone answered it.",
    );
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    expect(screen.queryByText(ANSWERED_LINE.approved)).toBeNull();
    expect(screen.queryByText(ANSWERED_LINE.denied)).toBeNull();
  });

  it("unanswered and the last: the line, then nothing is waiting", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    world.waiting = [];
    lookAgain();
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
    expect(heading()).toBe(NOTHING_WAITING);
    expect(screen.queryByText(ANSWER_DONE.approved.title)).toBeNull();
    expect(screen.getByRole("link", { name: OPEN_IN_ONECLI })).toBeTruthy();
  });

  it("an answer that found it gone claims nothing: the line says it left", async () => {
    world.waiting = [held("first", 30)];
    world.decide = () => {
      world.waiting = [];
      return refused(404, "not_found", "No such request waiting.");
    };
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
    expect(heading()).toBe(NOTHING_WAITING);
    expect(screen.queryByText(ANSWER_DONE.approved.title)).toBeNull();
  });
});

describe("the time left", () => {
  const sent = () =>
    calls
      .filter((call) => call.method === "PATCH")
      .map((call) => call.path.replace("/v2/approvals/", ""));

  it("reaches zero: the line says about to run out, and both buttons are still there and still answer the request drawn", async () => {
    world.waiting = [
      held("first", 30, { expiresAt: inSeconds(1.2) }),
      held("second", 10),
    ];
    renderPage();
    const request = within(await card());
    expect(request.getByText(/^[12] s left$/)).toBeTruthy();

    await act(() => vi.advanceTimersByTimeAsync(2_500));
    // The same place and look as the count.
    const line = request.getByText(ABOUT_TO_RUN_OUT);
    expect(line.tagName).toBe("TIME");
    expect(request.queryByText(/s left$/)).toBeNull();
    // The gateway still lists it, so it still waits: nothing else changes.
    expect(
      request.getByText("/v1/refunds/first", { exact: false }),
    ).toBeTruthy();
    expect(button("Approve")).toBeEnabled();
    expect(button("Deny")).toBeEnabled();
    expect(screen.queryByText(/ran out/)).toBeNull();

    fireEvent.click(button("Approve"));
    await screen.findByText(ANSWERED_LINE.approved);
    expect(sent()).toEqual(["first"]);
  });

  it("a device whose clock runs 10 minutes fast: the buttons are there on the first draw, and answer", async () => {
    // By this device's clock the request ended more than 7 minutes ago.
    world.waiting = [held("first", 600 + 19)];
    renderPage();
    const request = within(await card());
    expect(request.getByText(ABOUT_TO_RUN_OUT)).toBeTruthy();
    // There on the first draw, and off for its first second like any card.
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    await readable();
    expect(request.getByText(ABOUT_TO_RUN_OUT)).toBeTruthy();
    fireEvent.click(button("Deny"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.denied.title,
    });
    expect(sent()).toEqual(["first"]);
    expect(made("PATCH", "/v2/approvals/first")[0]?.body).toEqual({
      decision: "deny",
      vault: "v1",
    });
  });

  it("a device whose clock runs 10 minutes slow: the line never shows more than the hold's length", async () => {
    // By this device's clock the request is held 10 minutes from now.
    world.waiting = [held("first", -600)];
    renderPage();
    const request = within(await card());
    expect(request.getByText("3 min left")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(request.getByText("3 min left")).toBeTruthy();
    expect(request.queryByText(/1[0-9] min/)).toBeNull();
    expect(button("Approve")).toBeEnabled();
  });

  it("a request with no end the page can read is not counted", async () => {
    world.waiting = [held("first", 30, { expiresAt: null })];
    renderPage();
    const request = within(await card());
    expect(request.queryByText(/left$/)).toBeNull();
    expect(request.queryByText(ABOUT_TO_RUN_OUT)).toBeNull();
    await readable();
    expect(button("Approve")).toBeEnabled();
  });

  it("a request that really ran out: the API refuses the answer, and the next read takes the card away", async () => {
    world.waiting = [held("first", 179)];
    world.decide = () => {
      world.waiting = [];
      return refused(410, "gone", "The request ran out.");
    };
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
    expect(heading()).toBe(NOTHING_WAITING);
    expect(screen.queryByText(ANSWER_DONE.approved.title)).toBeNull();
  });
});

describe("a click never answers a request the person has not read", () => {
  const sent = () =>
    calls
      .filter((call) => call.method === "PATCH")
      .map((call) => call.path.replace("/v2/approvals/", ""));

  it("the first request the page shows has its buttons off for a second too: a click in that second sends nothing", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    // The command line tool opened the page under a click meant for
    // something else.
    await card();
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    pressBoth();
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    pressBoth();
    expect(sent()).toEqual([]);

    // After a second they work by themselves, and answer the request drawn.
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(button("Approve")).toBeEnabled();
    expect(button("Deny")).toBeEnabled();
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    expect(sent()).toEqual(["first"]);
  });

  it("after Approve on one request, the next one's buttons are off for a second: a second click sends nothing", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    await readable();
    // A double click: the second lands where the next card's button is.
    fireEvent.click(button("Approve"));
    await screen.findByText(ANSWERED_LINE.approved);
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    // Drawn as the ordinary disabled buttons, with no words of their own.
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    pressBoth();
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(button("Approve")).toBeDisabled();
    pressBoth();
    expect(sent()).toEqual(["first"]);

    // After a second they work by themselves, and answer the request drawn.
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(button("Approve")).toBeEnabled();
    expect(button("Deny")).toBeEnabled();
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    expect(sent()).toEqual(["first", "second"]);
    expect(made("PATCH", "/v2/approvals/second")[0]).toEqual({
      method: "PATCH",
      path: "/v2/approvals/second",
      organization: "o2",
      body: { decision: "approve", vault: "v1" },
    });
  });

  it("when a request goes away by itself, the one that takes its place waits a second too", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    // It ran out, or someone else answered it, just as the person clicks.
    world.waiting = [held("second", 10)];
    lookAgain();
    await screen.findByText(NO_LONGER_WAITING);
    expect(
      screen.getByText("/v1/refunds/second", { exact: false }),
    ).toBeTruthy();
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    pressBoth();
    await act(() => vi.advanceTimersByTimeAsync(600));
    pressBoth();
    expect(sent()).toEqual([]);

    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(button("Deny")).toBeEnabled();
    fireEvent.click(button("Deny"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.denied.title,
    });
    expect(sent()).toEqual(["second"]);
    expect(made("PATCH", "/v2/approvals/second")[0]?.body).toEqual({
      decision: "deny",
      vault: "v1",
    });
  });

  it("a request that takes the place of a state with no card waits a second: the done state's button was there", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    await readable();
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    world.waiting = [held("late", 1)];
    lookAgain();
    await card();
    expect(button("Approve")).toBeDisabled();
    pressBoth();
    expect(sent()).toEqual(["first"]);
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    expect(button("Approve")).toBeEnabled();
  });

  it("the answer is for the request drawn on the card, whatever the list holds by the click", async () => {
    world.waiting = [held("first", 30), held("second", 10)];
    renderPage();
    await card();
    await readable();
    // The list has changed under the page, which has not read it yet: an
    // older request of the session is now first in it.
    world.waiting = [held("oldest", 90), ...world.waiting];
    expect(
      screen.getByText("/v1/refunds/first", { exact: false }),
    ).toBeTruthy();
    fireEvent.click(button("Approve"));
    await screen.findByText(ANSWERED_LINE.approved);
    expect(sent()).toEqual(["first"]);
  });
});

describe("not available", () => {
  const notAvailable = async () => {
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: NOT_AVAILABLE.title,
      }),
    ).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe(
      "It may belong to another account. Sign in with the account that uses this vault, or ask whoever sent you the link.",
    );
    // No way into the dashboard, and nothing that says which case it is.
    // The one button asks again: a lookup can fail for a moment.
    expect(screen.queryByRole("link")).toBeNull();
    await waitFor(() =>
      expect(
        screen.getAllByRole("button").map((each) => each.textContent),
      ).toEqual(["Try again"]),
    );
    return document.body.textContent;
  };

  it("is one picture for a vault in none of the person's organizations, a session not in the vault, a missing session and a failed lookup, and shows no request", async () => {
    world.waiting = [held("first", 30)];
    const pictures: (string | null)[] = [];

    // The vault is in an organization the person is not in: what waits
    // on it is never asked for.
    world.vaultOrganization = "o9";
    renderPage();
    pictures.push(await notAvailable());
    expect(listReads()).toBe(0);
    cleanup();

    // The session is another vault's.
    world.vaultOrganization = "o2";
    world.session = { ...SESSION, vaultId: "v7" };
    renderPage();
    pictures.push(await notAvailable());
    cleanup();

    // No such session.
    world.session = null;
    renderPage();
    pictures.push(await notAvailable());
    cleanup();

    // The lookup failed before any vault answered: nothing more is asked.
    world.session = SESSION;
    apiFetch.mockImplementation(async (path, init) =>
      path === "/v2/me" ? refused(500, "internal") : answerOf(path, init),
    );
    const beforeFailed = listReads();
    renderPage();
    pictures.push(await notAvailable());
    expect(listReads()).toBe(beforeFailed);
    cleanup();

    // An id that is not one of ours is never put to the API.
    apiFetch.mockImplementation(answerOf);
    const before = calls.length;
    renderPage("v1", "../../o/o2");
    pictures.push(await notAvailable());
    expect(calls.length).toBe(before);

    // The same picture each time, with nothing of the waiting request.
    expect(new Set(pictures).size).toBe(1);
    expect(pictures[0]).not.toContain("api.stripe.com");
    expect(made("PATCH", "/v2/approvals/first")).toHaveLength(0);
  });

  it("Try again asks again: a lookup that failed once shows the request when the API answers", async () => {
    world.waiting = [held("first", 30)];
    apiFetch.mockImplementation(async (path, init) =>
      path === "/v2/me" ? refused(500, "internal") : answerOf(path, init),
    );
    renderPage();
    await notAvailable();
    expect(listReads()).toBe(0);

    apiFetch.mockImplementation(answerOf);
    fireEvent.click(button("Try again"));
    await card();
    expect(heading()).toBe(REQUEST_WAITING);
  });

  it("Try again on a page that is not the person's asks again, draws the same picture, and approvals are still never read", async () => {
    world.waiting = [held("first", 30)];
    world.vaultOrganization = "o9";
    renderPage();
    const first = await notAvailable();
    const before = calls.length;

    fireEvent.click(button("Try again"));
    await waitFor(() => expect(calls.length).toBeGreaterThan(before));
    expect(await notAvailable()).toBe(first);
    expect(listReads()).toBe(0);
  });

  it("asks what waits as soon as the vault answers, beside the session rather than after it", async () => {
    world.waiting = [held("first", 30)];
    let answerSession: () => void = () => undefined;
    const sessionAnswered = new Promise<void>((resolve) => {
      answerSession = resolve;
    });
    let sessionAsked = false;
    apiFetch.mockImplementation(async (path, init) => {
      if (path === "/v2/agent-sessions/s1") {
        sessionAsked = true;
        await sessionAnswered;
      }
      return answerOf(path, init);
    });
    renderPage();
    // The session is asked for and has not answered, and the list is
    // already asked for.
    await waitFor(() => expect(listReads()).toBe(1));
    expect(sessionAsked).toBe(true);
    expect(made("GET", "/v2/agent-sessions/s1")).toHaveLength(0);

    answerSession();
    await card();
    // The card is drawn from that read: it is not asked for again.
    expect(listReads()).toBe(1);
  });

  it("reads the session once on opening: the lookup's answer is the one the page shows", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    const request = within(await card());
    expect(request.getByText("scout")).toBeTruthy();
    await waitFor(() => expect(listReads()).toBeGreaterThan(0));
    expect(made("GET", "/v2/agent-sessions/s1")).toHaveLength(1);
  });
});

describe("an ended session", () => {
  it.each(["ended", "expired"] as const)(
    "%s: says it can ask for nothing more, links to the vault's sessions, and shows or asks for no request",
    async (status) => {
      world.session = { ...SESSION, status };
      world.waiting = [held("first", 30)];
      renderPage();
      expect(
        await screen.findByRole("heading", {
          level: 1,
          name: "This agent session has ended",
        }),
      ).toBeTruthy();
      expect(screen.getByRole("status").textContent).toBe(SESSION_ENDED.words);
      expect(SESSION_ENDED.words).toBe("It can ask for nothing more.");
      expect(
        screen.getByRole("link", { name: OPEN_IN_ONECLI }).getAttribute("href"),
      ).toBe("/o/o2/v/v1/sessions");
      expect(screen.queryByRole("button")).toBeNull();
      // At most the one read the lookup started, and no look after it.
      const read = listReads();
      expect(read).toBeLessThanOrEqual(1);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(listReads()).toBe(read);
    },
  );

  it("one that ends while the page is open says so within 10 seconds, and is not read again", async () => {
    renderPage();
    await screen.findByRole("heading", { level: 1, name: NOTHING_WAITING });
    world.session = { ...SESSION, status: "ended" };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "This agent session has ended",
      }),
    ).toBeTruthy();
    const reads = made("GET", "/v2/agent-sessions/s1").length;
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(made("GET", "/v2/agent-sessions/s1")).toHaveLength(reads);
  });

  it("a paused session is not over: its requests still show", async () => {
    world.session = { ...SESSION, status: "paused" };
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    await readable();
    expect(button("Approve")).toBeEnabled();
  });
});

describe("the read of waiting requests failing", () => {
  const failing = () => refused(403, "forbidden", "You cannot use the vault.");

  it("says so, and Try again reads again", async () => {
    world.listAnswer = failing;
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(COULD_NOT_CHECK);
    expect(COULD_NOT_CHECK).toBe("Could not check for requests.");
    // Nothing is claimed about what waits.
    expect(screen.queryByText(NOTHING_WAITING)).toBeNull();
    expect(screen.queryByRole("region", { name: "The request" })).toBeNull();

    world.listAnswer = null;
    world.waiting = [held("first", 30)];
    const before = listReads();
    fireEvent.click(button("Try again"));
    await card();
    expect(listReads()).toBe(before + 1);
    expect(screen.queryByRole("alert")).toBeNull();
    await readable();
  });

  it("a request already on the card stays, and can still be answered", async () => {
    world.waiting = [held("first", 30)];
    renderPage();
    await card();
    await readable();
    world.listAnswer = failing;
    lookAgain();
    expect((await screen.findByRole("alert")).textContent).toContain(
      COULD_NOT_CHECK,
    );
    expect(
      screen.getByText("/v1/refunds/first", { exact: false }),
    ).toBeTruthy();
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    expect(button("Try again")).toBeTruthy();

    world.listAnswer = null;
    fireEvent.click(button("Approve"));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.approved.title,
      }),
    ).toBeTruthy();
  });
});

describe("a request that came from a command", () => {
  const COMMAND = "gh pr list --limit 5";
  const WRITE_WORDS =
    "Approve the command lets this agent run it once: its calls that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.";
  const READ_WORDS =
    "Approve the command lets this agent run it once: its reads that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.";

  const reads = (row: V2Approval) => row.commandReadsOnly;

  /** As the gateway does: a command approved ends the waiting requests of
   *  that command its approval covers. Approved on a read, only the reads. */
  const endsItsCommand = (id: string) => {
    const answered = world.waiting.find((row) => row.id === id);
    world.waiting = world.waiting.filter(
      (row) =>
        row.id !== id &&
        (row.command !== answered?.command ||
          (answered !== undefined && reads(answered) && !reads(row))),
    );
    return json({ id, vaultId: "v1", status: "approved" });
  };

  /** A request that only reads, as the API says of it. */
  const READ = {
    commandReadsOnly: true,
    request: {
      method: "GET",
      host: "api.stripe.com",
      path: "/v1/charges",
      action: "List charges",
      details: [],
    },
  };

  it("a request with no command shows none, and offers no approval of one", async () => {
    world.waiting = [held("plain", 5)];
    renderPage();
    await card();
    await readable();
    expect(screen.queryByText(COMMAND_LABEL)).toBeNull();
    expect(screen.queryByRole("button", { name: /command/i })).toBeNull();
    expect(screen.queryByText(/Approve the command lets/)).toBeNull();
  });

  it("shows the command under its name, and Approve the command as the lesser answer under Approve", async () => {
    world.waiting = [
      held("cmd", 5, {
        command: COMMAND,
        request: {
          method: "POST",
          host: "api.stripe.com:443",
          path: "/v1/refunds",
          action: "Create refund",
          details: [],
        },
      }),
    ];
    renderPage();
    const request = within(await card());
    // The command is the value of its own name.
    expect(request.getByRole("term").textContent).toBe(COMMAND_LABEL);
    const shown = request.getByRole("definition");
    expect(shown.textContent).toBe(COMMAND);
    expect(shown.getAttribute("translate")).toBe("no");
    expect(shown.className).toContain("font-mono");
    // What it lets through, for a call that changes something.
    expect(request.getByText(WRITE_WORDS)).toBeTruthy();
    // Off for the card's first second, like the other answers.
    expect(button(APPROVE_THE_COMMAND)).toBeDisabled();
    await readable();
    expect(button(APPROVE_THE_COMMAND)).toBeEnabled();
    expect(button(APPROVE_THE_COMMAND).getAttribute("data-variant")).toBe(
      "outline",
    );
    expect(button("Approve").getAttribute("data-variant")).toBe("default");
    // Nothing took the keyboard.
    expect(document.activeElement).toBe(document.body);
  });

  it("a read says its reads, and names no host", async () => {
    world.waiting = [
      held("cmd", 5, {
        command: COMMAND,
        commandReadsOnly: true,
        request: {
          method: "GET",
          host: "api.github.com:443",
          path: "/repos/acme/site/pulls",
          action: "List pull requests",
          details: [],
        },
      }),
    ];
    renderPage();
    expect(within(await card()).getByText(READ_WORDS)).toBeTruthy();
    expect(READ_WORDS).not.toContain("github");
  });

  it("a very long command wraps inside the card, and is drawn as text whatever it holds", async () => {
    const long = `curl ${"https://example.com/".padEnd(480, "a")}`;
    const markup = '<a href="https://evil.example">click</a> <img src=x>';
    world.waiting = [
      held("long", 9, { command: long }),
      held("markup", 5, { command: markup }),
    ];
    renderPage();
    const first = within(await card()).getByRole("definition");
    expect(first.textContent).toBe(long);
    expect(first.className).toContain("wrap-anywhere");
    expect(first.className).toContain("min-w-0");
    expect(first.className).not.toContain("truncate");
    expect(first.className).not.toContain("whitespace-nowrap");
    expect(first.hasAttribute("title")).toBe(false);

    await readable();
    fireEvent.click(button("Deny"));
    await screen.findByText(ANSWERED_LINE.denied);
    const second = within(await card()).getByRole("definition");
    expect(second.textContent).toBe(markup);
    expect(second.children).toHaveLength(0);
    expect(screen.queryByRole("link", { name: "click" })).toBeNull();
    expect(document.querySelector('img[src="x"]')).toBeNull();
  });

  it("Approve the command sends approve_command for that request, then says the command is approved and nothing was sent", async () => {
    world.waiting = [held("cmd", 5, { command: COMMAND })];
    world.decide = endsItsCommand;
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    const done = await screen.findByRole("heading", {
      level: 1,
      name: "Command approved",
    });
    expect(done).toBeTruthy();
    expect(
      screen.getByText("scout can run it once. Nothing was sent yet."),
    ).toBeTruthy();
    expect(screen.queryByText(ANSWER_DONE.approved.words)).toBeNull();
    expect(made("PATCH", "/v2/approvals/cmd")).toEqual([
      {
        method: "PATCH",
        path: "/v2/approvals/cmd",
        organization: "o2",
        body: { decision: "approve_command", vault: "v1" },
      },
    ]);
    // The done state shows the command nowhere.
    expect(screen.queryByText(COMMAND)).toBeNull();
  });

  it("the command's other requests leave with it, and none of them reads as gone", async () => {
    world.waiting = [
      held("cmd-1", 30, { command: COMMAND }),
      held("cmd-2", 20, { command: COMMAND }),
      held("other", 10, { command: "gh pr view 7" }),
    ];
    // The answer lands before the next read: until then the list the page
    // holds still has the command's other request.
    world.decide = endsItsCommand;
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    expect(
      await screen.findByText(ANSWERED_LINE.command_approved),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("definition").textContent).toBe("gh pr view 7"),
    );
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    expect(screen.getByText(ANSWERED_LINE.command_approved)).toBeTruthy();
    expect(made("PATCH", "/v2/approvals/cmd-2")).toEqual([]);
  });

  it("approved on a read, the command's reads leave with it and its change stays to be answered", async () => {
    world.waiting = [
      held("read-1", 30, { command: COMMAND, ...READ }),
      held("read-2", 20, { command: COMMAND, ...READ }),
      held("write", 10, { command: COMMAND }),
    ];
    world.decide = endsItsCommand;
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    expect(
      await screen.findByText(ANSWERED_LINE.command_approved),
    ).toBeTruthy();
    // The change of the same command still waits, on its own card.
    await waitFor(() =>
      expect(
        screen.getByText("/v1/refunds/write", { exact: false }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    await readable();
    lookAgain();
    await waitFor(() => expect(listReads()).toBeGreaterThan(2));
    expect(
      screen.getByText("/v1/refunds/write", { exact: false }),
    ).toBeTruthy();
    // And it can still be answered.
    fireEvent.click(button("Approve"));
    await screen.findByRole("heading", {
      level: 1,
      name: ANSWER_DONE.approved.title,
    });
    expect(made("PATCH", "/v2/approvals/read-2")).toEqual([]);
    expect(made("PATCH", "/v2/approvals/write")[0]?.body).toEqual({
      decision: "approve",
      vault: "v1",
    });
  });

  it("approved on a read, a change of the same command that leaves by itself reads as gone", async () => {
    world.waiting = [
      held("read", 30, { command: COMMAND, ...READ }),
      held("write", 10, { command: COMMAND }),
    ];
    world.decide = endsItsCommand;
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    await waitFor(() =>
      expect(
        screen.getByText("/v1/refunds/write", { exact: false }),
      ).toBeTruthy(),
    );
    // It ran out: the approval of the read did not cover it.
    world.waiting = [];
    lookAgain();
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
  });

  it("the command of a request that waits on its connection: the done state says the request goes out", async () => {
    world.waiting = [held("held", 5, { command: COMMAND, kept: false })];
    world.decide = endsItsCommand;
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    await screen.findByRole("heading", { level: 1, name: "Command approved" });
    expect(
      screen.getByText(
        "scout can finish this run of it. This request goes out now.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
  });

  it("a Git LFS download, a POST that only reads, says its reads", async () => {
    world.waiting = [
      held("lfs", 5, {
        command: "git lfs pull",
        commandReadsOnly: true,
        request: {
          method: "POST",
          host: "github.com:443",
          path: "/acme/site.git/info/lfs/objects/batch",
          action: null,
          details: [],
        },
      }),
    ];
    renderPage();
    expect(within(await card()).getByText(READ_WORDS)).toBeTruthy();
  });

  it("a GET the gateway judged to act says its calls", async () => {
    world.waiting = [
      held("acts", 5, {
        command: "aws s3 rm s3://bucket/key",
        commandReadsOnly: false,
        request: { ...READ.request },
      }),
    ];
    renderPage();
    expect(within(await card()).getByText(WRITE_WORDS)).toBeTruthy();
  });

  it("a request on its connection that the list lets go of before the approval's reply lands: the done state still says it goes out", async () => {
    world.waiting = [held("held", 5, { command: COMMAND, kept: false })];
    let reply = (): void => undefined;
    world.decide = (id) =>
      new Promise<Response>((resolve) => {
        reply = () => resolve(json({ id, vaultId: "v1", status: "approved" }));
      });
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    await waitFor(() =>
      expect(made("PATCH", "/v2/approvals/held")).toHaveLength(1),
    );
    // The gateway let the call go, and a read says so before the reply.
    world.waiting = [];
    lookAgain();
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "The request" })).toBeNull(),
    );
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    await act(async () => {
      reply();
      await Promise.resolve();
    });
    await screen.findByRole("heading", { level: 1, name: "Command approved" });
    expect(
      screen.getByText(
        "scout can finish this run of it. This request goes out now.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
  });

  it("approved on a request that waits on its connection, a request of the same command that OneCLI kept stays, and reads as gone if it leaves by itself", async () => {
    world.waiting = [
      held("held", 30, { command: COMMAND, kept: false }),
      held("kept", 10, { command: COMMAND }),
    ];
    world.decide = (id) => {
      world.waiting = world.waiting.filter((row) => row.id !== id);
      return json({ id, vaultId: "v1", status: "approved" });
    };
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    await waitFor(() =>
      expect(
        screen.getByText("/v1/refunds/kept", { exact: false }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    // It ran out: the approval did not cover it.
    world.waiting = [];
    lookAgain();
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
  });

  it("approved on a request OneCLI kept, a request of the same command that waits on its connection stays, and reads as gone if it leaves by itself", async () => {
    world.waiting = [
      held("kept", 30, { command: COMMAND }),
      held("held", 10, { command: COMMAND, kept: false }),
    ];
    world.decide = (id) => {
      world.waiting = world.waiting.filter((row) => row.id !== id);
      return json({ id, vaultId: "v1", status: "approved" });
    };
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    await waitFor(() =>
      expect(
        screen.getByText("/v1/refunds/held", { exact: false }),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(NO_LONGER_WAITING)).toBeNull();
    // Its connection closed: the approval was for the next run, not for it.
    world.waiting = [];
    lookAgain();
    expect(await screen.findByText(NO_LONGER_WAITING)).toBeTruthy();
  });

  it("a request OneCLI kept says nothing of not keeping it", async () => {
    world.waiting = [held("cmd", 5, { command: COMMAND })];
    renderPage();
    await card();
    expect(screen.queryByText(COULD_NOT_KEEP)).toBeNull();
  });

  describe("that OneCLI could not keep", () => {
    const only = (id: string, minutes: number) =>
      held(id, minutes, { command: COMMAND, commandOnly: true });

    /** The card's first second passes. It has no Approve to turn on. */
    const read = async () => {
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(button(APPROVE_THE_COMMAND)).toBeEnabled();
      expect(button("Deny")).toBeEnabled();
    };

    it("has no Approve: a line over the answers says why, and Approve the command is the main answer beside Deny", async () => {
      world.waiting = [only("only", 5)];
      renderPage();
      const request = within(await card());
      const why = request.getByText(COULD_NOT_KEEP);
      const answers = button("Deny").parentElement;
      expect(
        [...(answers?.children ?? [])].map((answer) => answer.textContent),
      ).toEqual(["Deny", APPROVE_THE_COMMAND]);
      expect(button(APPROVE_THE_COMMAND).getAttribute("data-variant")).toBe(
        "default",
      );
      expect(button("Deny").getAttribute("data-variant")).toBe("outline");
      // The command, why it is the way, what approving it lets through,
      // then the answers.
      const note = request.getByText(WRITE_WORDS);
      const following = Node.DOCUMENT_POSITION_FOLLOWING;
      const inOrder = [
        request.getByRole("definition"),
        why,
        note,
        button("Deny"),
      ];
      for (const [at, part] of inOrder.slice(1).entries())
        expect(inOrder[at]!.compareDocumentPosition(part) & following).toBe(
          following,
        );
      expect(request.getByRole("definition").textContent).toBe(COMMAND);
      // Off for the card's first second, like every answer.
      expect(button(APPROVE_THE_COMMAND)).toBeDisabled();
      await read();
    });

    it("Approve the command sends approve_command, then says the agent can run it once and nothing was sent", async () => {
      world.waiting = [only("only", 5)];
      world.decide = endsItsCommand;
      renderPage();
      await card();
      await read();
      fireEvent.click(button(APPROVE_THE_COMMAND));
      await screen.findByRole("heading", {
        level: 1,
        name: "Command approved",
      });
      expect(
        screen.getByText("scout can run it once. Nothing was sent yet."),
      ).toBeTruthy();
      expect(made("PATCH", "/v2/approvals/only")).toEqual([
        {
          method: "PATCH",
          path: "/v2/approvals/only",
          organization: "o2",
          body: { decision: "approve_command", vault: "v1" },
        },
      ]);
    });

    it("Deny denies it", async () => {
      world.waiting = [only("only", 5)];
      renderPage();
      await card();
      await read();
      fireEvent.click(button("Deny"));
      await screen.findByRole("heading", {
        level: 1,
        name: ANSWER_DONE.denied.title,
      });
      expect(made("PATCH", "/v2/approvals/only")[0]?.body).toEqual({
        decision: "deny",
        vault: "v1",
      });
    });
  });

  it("while the approval of a command is on its way, its button says so and no second answer is sent", async () => {
    world.waiting = [held("cmd", 5, { command: COMMAND })];
    let land: (answer: Response) => void = () => undefined;
    world.decide = () =>
      new Promise<Response>((resolve) => {
        land = resolve;
      });
    renderPage();
    await card();
    await readable();
    fireEvent.click(button(APPROVE_THE_COMMAND));
    const busy = await screen.findByRole("button", {
      name: "Approving the command…",
    });
    expect(busy).toBeDisabled();
    expect(button("Approve")).toBeDisabled();
    expect(button("Deny")).toBeDisabled();
    pressBoth();
    expect(made("PATCH", "/v2/approvals/cmd")).toHaveLength(1);
    world.waiting = [];
    land(json({ id: "cmd", vaultId: "v1", status: "approved" }));
    await screen.findByRole("heading", { level: 1, name: "Command approved" });
  });
});
