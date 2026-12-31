import { afterEach, expect, it, vi } from "vitest";
import { faviconRoutes } from "./favicon";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("returns 502 when the favicon request times out", async () => {
  const signal = AbortSignal.abort(
    new DOMException("Timed out", "TimeoutError"),
  );
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return new Response("icon");
  });

  const res = await faviconRoutes().request("/?domain=example.com");
  expect(res.status).toBe(502);
  expect(AbortSignal.timeout).toHaveBeenCalledWith(5000);
});

it("keeps successful icons cacheable", async () => {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response("icon", {
        headers: { "Content-Type": "image/png" },
      }),
  );
  const res = await faviconRoutes().request("/?domain=example.com");
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("image/png");
  expect(res.headers.get("Cache-Control")).toBe(
    "public, max-age=86400, immutable",
  );
  expect(await res.text()).toBe("icon");
});
