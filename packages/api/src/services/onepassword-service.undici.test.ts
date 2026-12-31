import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Headers as undiciHeaders,
  Request as undiciRequest,
  Response as undiciResponse,
} from "undici";

import { withPeerAddress } from "../lib/auth-peer-address";

/** What the SDK's WASM core sees when it runs inside a call, captured by the mock. */
interface SdkView {
  request: Request;
  headers: Headers;
  response: Response;
}

interface InFlightGate {
  entered: Promise<void>;
  markEntered: () => void;
  release: () => void;
  released: Promise<void>;
}

const createGate = (): InFlightGate => {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => {
    markEntered = r;
  });
  const released = new Promise<void>((r) => {
    release = r;
  });
  return { entered, markEntered, release, released };
};

const sdk = vi.hoisted(() => ({
  /** FIFO queue of gates for in-flight `secrets.resolve` calls. */
  gates: [] as InFlightGate[],
  /** Runs inside the SDK call, before it pauses at its gate. */
  inside: undefined as undefined | (() => Promise<void>),
}));

vi.mock("@1password/sdk", () => ({
  RateLimitExceededError: class RateLimitExceededError extends Error {},
  createClient: async () => ({
    secrets: {
      resolve: async () => {
        const gate = sdk.gates.shift();
        await sdk.inside?.();
        if (gate) {
          gate.markEntered();
          await gate.released;
        }
        return "secret";
      },
    },
  }),
}));

const { resolveSecret } = await import("./onepassword-service");

let server: Server;
let url: string;

beforeAll(async () => {
  server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const startInFlight = (opRef: string) => {
  const gate = createGate();
  sdk.gates.push(gate);
  const call = resolveSecret("token-a", opRef);
  const ready = Promise.race([
    gate.entered,
    call.then(
      () => {
        throw new Error("resolveSecret settled before reaching in-flight gate");
      },
      (err: unknown) => {
        throw err;
      },
    ),
  ]);
  return { call, ready, release: gate.release };
};

describe("a 1Password call in flight does not leak undici into other requests", () => {
  it("lets another request rebuild its Request while an SDK call is running", async () => {
    sdk.gates.length = 0;
    sdk.inside = undefined;
    // Built by the server before the SDK call starts, as a real request is.
    const incoming = new Request("http://localhost/x", { method: "POST" });
    const inFlight = startInFlight("op://v/i/f");
    try {
      await inFlight.ready;

      const rebuilt = withPeerAddress(incoming, "203.0.113.7");
      expect(rebuilt.headers.get("x-onecli-peer-ip")).toBe("203.0.113.7");
      expect(rebuilt instanceof Request).toBe(true);
      expect(new Headers() instanceof Headers).toBe(true);
    } finally {
      inFlight.release();
    }
    await expect(inFlight.call).resolves.toBe("secret");
  });

  it("keeps other requests on Node's own fetch and Response meanwhile", async () => {
    sdk.gates.length = 0;
    sdk.inside = undefined;
    const inFlight = startInFlight("op://v/i/f");
    try {
      await inFlight.ready;

      const res = await fetch(url);
      expect(res instanceof undiciResponse).toBe(false);
      expect(await res.text()).toBe("ok");
    } finally {
      inFlight.release();
    }
    await inFlight.call;
  });

  it("stays correct as overlapping SDK calls finish one by one", async () => {
    sdk.gates.length = 0;
    sdk.inside = undefined;
    const incoming = () => new Request(url);
    const early = [incoming(), incoming()];
    const first = startInFlight("op://v/i/f");
    let second: ReturnType<typeof startInFlight> | undefined;
    try {
      await first.ready;
      second = startInFlight("op://v/i/g");
      await second.ready;

      first.release();
      await first.call;
      // The first call has finished while the second is still in flight.
      expect(withPeerAddress(early[0]!, "198.51.100.1")).toBeInstanceOf(
        Request,
      );
    } finally {
      first.release();
      second?.release();
    }
    await second.call;
    expect(withPeerAddress(early[1]!, "198.51.100.1")).toBeInstanceOf(Request);
  });
});

describe("the SDK still gets one self-consistent undici", () => {
  it("builds Request/Headers/Response and fetches through undici inside a call", async () => {
    sdk.gates.length = 0;
    let view: SdkView | undefined;
    sdk.inside = async () => {
      const request = new Request(url, { method: "GET" });
      const headers = new Headers({ a: "b" });
      const response = await globalThis.fetch(request);
      expect(Request.prototype).toBe(undiciRequest.prototype);
      expect(Response.prototype).toBe(undiciResponse.prototype);
      expect(Headers.prototype).toBe(undiciHeaders.prototype);
      expect(Response.json({ ok: true })).toBeInstanceOf(undiciResponse);
      // The SDK's own `instanceof Response` check passes on what fetch returned.
      expect(response instanceof Response).toBe(true);
      view = { request, headers, response };
      expect(await response.text()).toBe("ok");
    };
    const inFlight = startInFlight("op://v/i/f");
    try {
      await inFlight.ready;
    } finally {
      inFlight.release();
      sdk.inside = undefined;
    }
    await inFlight.call;

    expect(view!.request).toBeInstanceOf(undiciRequest);
    expect(view!.headers).toBeInstanceOf(undiciHeaders);
    expect(view!.response).toBeInstanceOf(undiciResponse);
  });

  it("builds Node's own classes again right after a call", () => {
    expect(new Request(url)).not.toBeInstanceOf(undiciRequest);
    expect(new Headers()).not.toBeInstanceOf(undiciHeaders);
    expect(Response.prototype === undiciResponse.prototype).toBe(false);
    expect(Response.json({ ok: true })).not.toBeInstanceOf(undiciResponse);
  });
});
