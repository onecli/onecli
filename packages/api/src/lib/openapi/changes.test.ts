import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `GET /v2/changes`, with the listener and the database as stand-ins and
// the clock in the test's hands: what goes over the wire, and when. The
// same route on a real database is in `changes.pg.test.ts`.
await vi.hoisted(async () => {
  (await import("../../testing/build-capabilities")).installTestCapabilities(
    false,
  );
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  // Never dialled: the listener below is a stand-in. The hub only asks
  // that there is a database to listen on.
  process.env.DATABASE_URL = "postgresql://onecli@db.invalid/onecli";
});

const USER = "user-1";
const ORG = "org-1";

interface Handlers {
  onSignal: (signal: { organizationId: string; vaultId: string }) => void;
  onListening: () => void;
}

const state = vi.hoisted(() => ({
  /** The vaults the database says the caller can use. */
  usable: [] as string[],
  /** What the database was asked about vaults. */
  vaultReads: [] as unknown[],
  /** What the process's one hub started, on its first stream. */
  listeners: [] as Handlers[],
}));

const logs = vi.hoisted(() => {
  const spies = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { ...spies, child: () => spies };
});
vi.mock("../logger", () => ({ logger: logs }));

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    apiKey: { findUnique: async () => null },
    user: {
      findUnique: async ({ select }: { select?: Record<string, unknown> }) =>
        select?.organizationMemberships
          ? { organizationMemberships: [{ organizationId: ORG }] }
          : { id: USER, email: "owner@example.test" },
    },
    organizationMember: { findFirst: async () => ({ organizationId: ORG }) },
    workspace: {
      findFirst: async () => ({ id: "ws-1", organizationId: ORG }),
      findUnique: async () => ({ organizationId: ORG }),
      findMany: async (args: unknown) => {
        state.vaultReads.push(args);
        return state.usable.map((id) => ({ id }));
      },
    },
  },
}));

vi.mock("../change-listener", () => ({
  listenForChanges: (handlers: Handlers) => {
    state.listeners.push(handlers);
    return { close: async () => undefined };
  },
}));

import {
  KEEP_ALIVE_MS,
  STREAM_LIFETIME_MS,
  STREAM_LIFETIME_SPREAD_MS,
  registerChangeRoutes,
} from "./changes";
import { errorBodySchema } from "./errors";
import { createV2Router } from "./route";
import { initAccessCheck } from "../../providers/access-check";
import { initSession } from "../../providers/session";
import {
  NOTICE_INTERVAL_MS,
  STREAMS_PER_PERSON,
} from "../../services/change-feed";
import { changeHub } from "../../services/change-hub";
import { fixedAccessCheck } from "../../testing/fixed-access-check";

const RESYNC = "event: resync\ndata: {}\n\n";
const KEEP_ALIVE = ": keep-alive\n\n";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

describe("GET /v2/changes", () => {
  let app: ReturnType<typeof createV2Router>;
  let opened: { close: () => Promise<void> }[];

  /** Opens a stream. `read` answers its next piece, or null at its end. */
  const open = async () => {
    const res = await app.request("/changes");
    if (res.status !== 200 || !res.body)
      throw new Error(`no stream: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const stream = {
      res,
      read: async (): Promise<string | null> => {
        const { done, value } = await reader.read();
        return done ? null : decoder.decode(value);
      },
      close: () => reader.cancel(),
    };
    opened.push(stream);
    return stream;
  };

  /** The listener the hub started. */
  const listener = (): Handlers => {
    const handlers = state.listeners.at(-1);
    if (!handlers) throw new Error("the hub is not listening");
    return handlers;
  };

  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    state.usable = [];
    state.vaultReads = [];
    opened = [];
    logs.error.mockReset();
    initSession({
      getSession: async () => ({ id: "sub-1", email: "owner@example.test" }),
    });
    initAccessCheck(fixedAccessCheck("member"));
    app = createV2Router();
    registerChangeRoutes(app);
  });

  afterEach(async () => {
    for (const stream of opened) await stream.close();
    await settle();
    initAccessCheck(null);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("answers an event stream that no proxy may hold back or keep", async () => {
    const { res } = await open();
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("starts with a resync", async () => {
    const stream = await open();
    expect(await stream.read()).toBe(RESYNC);
  });

  it("a signal for the caller's organization becomes an activity event, with the vaults they can use", async () => {
    const stream = await open();
    await stream.read();
    state.usable = ["vault-1"];
    listener().onSignal({ organizationId: ORG, vaultId: "vault-1" });
    listener().onSignal({ organizationId: ORG, vaultId: "vault-2" });
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(await stream.read()).toBe(
      'event: activity\ndata: {"vaultIds":["vault-1"]}\n\n',
    );
  });

  it("another organization's signal is neither sent nor even asked about", async () => {
    const stream = await open();
    await stream.read();
    listener().onSignal({ organizationId: "org-2", vaultId: "vault-9" });
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 2);
    expect(state.vaultReads).toEqual([]);

    // The next piece is the caller's own, so nothing came before it.
    state.usable = ["vault-1"];
    listener().onSignal({ organizationId: ORG, vaultId: "vault-1" });
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(await stream.read()).toBe(
      'event: activity\ndata: {"vaultIds":["vault-1"]}\n\n',
    );
    expect(JSON.stringify(state.vaultReads)).not.toContain("vault-9");
  });

  it("the listener listening again is a resync on every open stream", async () => {
    const stream = await open();
    await stream.read();
    listener().onListening();
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS);
    expect(await stream.read()).toBe(RESYNC);
  });

  it("writes a line that says nothing, so a quiet stream stays open", async () => {
    const stream = await open();
    await stream.read();
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
    expect(await stream.read()).toBe(KEEP_ALIVE);
  });

  it.each([
    ["at its shortest", 0, STREAM_LIFETIME_MS],
    ["at its longest", 0.999, STREAM_LIFETIME_MS + STREAM_LIFETIME_SPREAD_MS],
  ])(
    "ends by itself once it has lived its time, %s",
    async (_which, chance, lifetime) => {
      vi.spyOn(Math, "random").mockReturnValue(chance);
      const stream = await open();
      expect(await stream.read()).toBe(RESYNC);

      await vi.advanceTimersByTimeAsync(Math.floor(lifetime) - 1_000);
      const before: string[] = [];
      // Everything written so far is a keep-alive line: the stream is open.
      for (
        let n = 0;
        n < Math.floor((lifetime - 1_000) / KEEP_ALIVE_MS);
        n += 1
      )
        before.push((await stream.read()) ?? "ended");
      expect(new Set(before)).toEqual(new Set([KEEP_ALIVE]));

      await vi.advanceTimersByTimeAsync(1_000);
      let last = await stream.read();
      while (last === KEEP_ALIVE) last = await stream.read();
      expect(last).toBeNull();
    },
  );

  it("refuses one stream more than a person's seats, and says how long to wait", async () => {
    for (let n = 0; n < STREAMS_PER_PERSON; n += 1) await open();
    const res = await app.request("/changes");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(errorBodySchema.parse(await res.json()).error.code).toBe(
      "rate_limited",
    );
  });

  it("a stream its reader closed gives its seat back, and hears nothing more", async () => {
    const streams = [];
    for (let n = 0; n < STREAMS_PER_PERSON; n += 1) streams.push(await open());
    expect((await app.request("/changes")).status).toBe(429);
    await streams[0]?.close();
    await settle();
    // It opens: `open` throws on anything but a stream.
    await open();

    // With every stream closed, a signal is checked for nobody.
    for (const stream of opened) await stream.close();
    await settle();
    state.usable = ["vault-1"];
    listener().onSignal({ organizationId: ORG, vaultId: "vault-1" });
    await vi.advanceTimersByTimeAsync(NOTICE_INTERVAL_MS * 2);
    expect(state.vaultReads).toEqual([]);
  });

  it("a stream that cannot start just ends: its seat is free, and its reader is told nothing", async () => {
    vi.spyOn(changeHub(), "subscribe").mockImplementation(() => {
      throw new Error("PLANTED cannot listen");
    });
    for (let n = 0; n < STREAMS_PER_PERSON + 1; n += 1) {
      const stream = await open();
      expect(await stream.read()).toBeNull();
    }
    expect(logs.error).toHaveBeenCalledTimes(STREAMS_PER_PERSON + 1);
    expect(JSON.stringify(logs.error.mock.calls)).not.toContain("PLANTED");
  });
});

describe("GET /v2/changes, as the API's document declares it", () => {
  const document: unknown = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../../openapi/v2.json"),
      "utf8",
    ),
  );
  const paths = isRecord(document) ? document.paths : undefined;
  const item = isRecord(paths) ? paths["/v2/changes"] : undefined;
  const operation = isRecord(item) ? item.get : undefined;

  it("is for a signed-in person, and for no key", () => {
    expect(isRecord(operation) && operation["x-onecli-access"]).toEqual({
      credentials: ["personSession"],
      role: "member",
    });
  });

  it("answers an event stream", () => {
    const responses = isRecord(operation) ? operation.responses : undefined;
    const ok = isRecord(responses) ? responses["200"] : undefined;
    expect(
      isRecord(ok) && isRecord(ok.content) && Object.keys(ok.content),
    ).toEqual(["text/event-stream"]);
  });
});
