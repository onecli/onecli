// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { PageAbout, pageAboutSeenKey } from "./page-about";
import { PAGE_ABOUT } from "./page-about-words";

const mark = () => screen.getByRole("button", { name: "About this page" });

describe("a page's ? note", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => vi.useRealTimers());

  it("opens by itself on a first visit, and only when asked after it closes", async () => {
    const first = render(<PageAbout id="services" />);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      PAGE_ABOUT.services,
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(window.localStorage.getItem(pageAboutSeenKey("services"))).toBe("1");
    first.unmount();

    render(<PageAbout id="services" />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    await userEvent.hover(mark());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      PAGE_ABOUT.services,
    );
  });

  it("closes by itself after a few seconds, and counts as seen", async () => {
    vi.useFakeTimers();
    render(<PageAbout id="access" />);
    await act(async () => {});
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    expect(window.localStorage.getItem(pageAboutSeenKey("access"))).toBe("1");
  });

  it("a page left before the note closes shows it again next time", async () => {
    const first = render(<PageAbout id="sessions" />);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    first.unmount();
    expect(
      window.localStorage.getItem(pageAboutSeenKey("sessions")),
    ).toBeNull();
  });

  // The page replaces its skeleton: opening there too would show the
  // note twice on one visit.
  it("inside a page's skeleton, waits for the page to open by itself", async () => {
    const skeleton = render(
      <ScreenSkeleton label="Loading services">
        <PageAbout id="services" />
      </ScreenSkeleton>,
    );
    await act(async () => {});
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(
      window.localStorage.getItem(pageAboutSeenKey("services")),
    ).toBeNull();
    skeleton.unmount();

    render(<PageAbout id="services" />);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });

  it("a note that opens only when asked never opens by itself", async () => {
    render(<PageAbout id="vault" opensByItself={false} />);
    await act(async () => {});
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(window.localStorage.getItem(pageAboutSeenKey("vault"))).toBeNull();
    await userEvent.click(mark());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      PAGE_ABOUT.vault,
    );
  });

  // Storage that is full reads but refuses the write: the note must close
  // all the same, and stay closed for this page.
  it("closes on Escape even when storage is full", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("storage is full");
    });
    render(<PageAbout id="access" />);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    vi.restoreAllMocks();
  });

  // On a phone the "?" is how the first visit's note is put away.
  it("a tap on the ? closes the first visit's note, and counts it as seen", async () => {
    render(<PageAbout id="services" />);
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    fireEvent.pointerDown(mark(), { pointerType: "touch" });
    fireEvent.click(mark());
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(window.localStorage.getItem(pageAboutSeenKey("services"))).toBe("1");
  });

  it("a note opened again on hover is not closed by the first visit's timer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<PageAbout id="services" />);
    await act(async () => {});
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    await user.hover(mark());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(9000);
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  // A note opens by itself on a first visit: it must read at a glance.
  it("says each page in two short sentences at most", () => {
    for (const words of Object.values(PAGE_ABOUT)) {
      expect(words.match(/[.!?](?=\s|$)/g)?.length ?? 0).toBeLessThanOrEqual(2);
      expect(words.split(" ").length).toBeLessThanOrEqual(16);
    }
  });
});
