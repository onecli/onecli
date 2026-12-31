import { afterEach, expect, it, vi } from "vitest";
import { apiFetch } from "@/lib/api-fetch";
import { watchChanges } from "@/lib/live/watch-changes";
import { readChanges, SILENCE_LIMIT_MS } from "./v2-changes";
vi.mock("@/lib/api-fetch", () => ({ apiFetch: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("reads split events and ignores comments, unknown events and malformed data", async () => {
  const onNotice = vi.fn();
  const body = new ReadableStream({
    start(controller) {
      for (const part of [
        ": ping\n\nevent: res",
        'ync\ndata: {}\n\nevent: unknown\ndata: {}\n\nevent: activity\ndata: bad\n\nevent: activity\ndata: {"vaultIds":[1]}\n\nevent: activity\ndata: {"vaultIds":["wo',
        'rk"]}\n\n',
      ])
        controller.enqueue(new TextEncoder().encode(part));
      controller.close();
    },
  });
  vi.mocked(apiFetch).mockResolvedValue(new Response(body));
  await readChanges("team", new AbortController().signal, onNotice);
  expect(apiFetch).toHaveBeenCalledWith(
    "/v2/changes",
    expect.objectContaining({
      headers: { "X-Organization-Id": "team", Accept: "text/event-stream" },
    }),
  );
  expect(onNotice.mock.calls).toEqual([
    [{ event: "resync" }],
    [{ event: "activity", vaultIds: ["work"] }],
  ]);
});

it("drops buffered notices after abort", async () => {
  const stop = new AbortController();
  const onNotice = vi.fn(() => stop.abort());
  vi.mocked(apiFetch).mockResolvedValue(
    new Response("event: resync\ndata: {}\n\n".repeat(2)),
  );
  await readChanges("team", stop.signal, onNotice);
  expect(onNotice).toHaveBeenCalledTimes(1);
});

it("aborts a silent request", async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch).mockImplementation(
    (_path, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      ),
  );
  const failed = expect(
    readChanges("team", new AbortController().signal, vi.fn()),
  ).rejects.toThrow("silent");
  await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS);
  await failed;
});

it("reopens after EOF, honors Retry-After and stops on refusal", async () => {
  vi.useFakeTimers();
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(new Response("event: resync\ndata: {}\n\n"))
    .mockResolvedValueOnce(
      new Response("", { status: 429, headers: { "Retry-After": "10" } }),
    )
    .mockResolvedValueOnce(new Response("", { status: 403 }));
  const onNotice = vi.fn();
  const watch = watchChanges({
    organizationId: "team",
    signal: new AbortController().signal,
    onNotice,
  });
  await vi.advanceTimersByTimeAsync(10000);
  expect(onNotice.mock.calls).toEqual([[{ event: "resync" }]]);
  expect(apiFetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  await watch;
  expect(apiFetch).toHaveBeenCalledTimes(3);
});
