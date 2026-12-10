// @vitest-environment jsdom
import { Suspense } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOnpremAuthClient } from "./auth-client";

/**
 * The session is read from the API once per page, however often anything
 * reads it.
 *
 * The session store starts itself (and fetches the session, aborting the
 * fetch before) whenever it is read while nothing listens to it. React's
 * subscription lands only after the first renders, so on the sign-in pages
 * every early render read it afresh: hundreds of session requests in two
 * seconds, enough to use up the API's rate limit for everyone.
 */

let sessionFetches = 0;

beforeEach(() => {
  sessionFetches = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("/get-session")) sessionFetches++;
      // A real request takes a moment, which is the window reads land in.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response("null", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Read like renders spread over frames: often, and for longer than the
 * store's one-second grace before it stops, which is when it starts again.
 * The clock is faked, so the second and a half costs no real time.
 */
const readOften = async (read: () => void) => {
  for (let ms = 0; ms < 1500; ms++) {
    read();
    await vi.advanceTimersByTimeAsync(1);
  }
  await vi.advanceTimersByTimeAsync(20);
};

describe("the session is read once", { timeout: 10_000 }, () => {
  it("fetches once however often the store is read", async () => {
    vi.useFakeTimers();
    const client = createOnpremAuthClient();
    const session = client.$store.atoms.session;
    expect(session).toBeDefined();

    await readOften(() => session?.get());

    expect(sessionFetches).toBe(1);
  });

  it("fetches once when renders of the provider are thrown away", async () => {
    // React may render the provider many times before it first commits
    // (on the sign-in pages, a hydration that started over hundreds of
    // times). A render that never commits keeps nothing, not even its memo.
    // Here a child suspends on first mount, so each try is thrown away.
    vi.resetModules();
    vi.useFakeTimers();
    const { OnpremAuthProvider: Provider } =
      await import("./auth-provider-onprem");
    let tries = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const SuspendsAtFirst = () => {
      tries++;
      if (tries < 20) {
        // A fresh pending value each try, so React tries again.
        throw tries < 19 ? Promise.resolve() : gate;
      }
      return null;
    };

    render(
      <Suspense fallback={null}>
        <Provider>
          <SuspendsAtFirst />
        </Provider>
      </Suspense>,
    );
    await readOften(() => {});
    release();
    await readOften(() => {});

    expect(tries).toBeGreaterThan(1);
    expect(sessionFetches).toBe(1);
  });
});

describe("one client per tab, never one per server", () => {
  it("keeps one client for the tab", async () => {
    vi.resetModules();
    const { getOnpremAuthClient } = await import("./auth-client");
    expect(getOnpremAuthClient()).toBe(getOnpremAuthClient());
  });

  it("builds a fresh client per call on the server", async () => {
    vi.resetModules();
    vi.stubGlobal("window", undefined);
    const { getOnpremAuthClient } = await import("./auth-client");
    const first = getOnpremAuthClient();
    const second = getOnpremAuthClient();
    vi.unstubAllGlobals();
    expect(first).not.toBe(second);
  });
});
