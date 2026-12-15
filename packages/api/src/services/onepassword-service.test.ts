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

const sdk = vi.hoisted(() => ({
  /** Resolves the in-flight `secrets.resolve` call. */
  release: undefined as undefined | (() => void),
  /** Runs inside the SDK call, before it is released. */
  inside: undefined as undefined | (() => Promise<void>),
}));

vi.mock("@1password/sdk", () => ({
  createClient: async () => ({
    secrets: {
      resolve: async () => {
        await sdk.inside?.();
        await new Promise<void>((resolve) => (sdk.release = resolve));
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

const untilInFlight = async () => {
  while (!sdk.release) await new Promise((r) => setTimeout(r, 1));
};

describe("a 1Password call in flight does not leak undici into other requests", () => {
  it("lets another request rebuild its Request while an SDK call is running", async () => {
    sdk.release = undefined;
    sdk.inside = undefined;
    // Built by the server before the SDK call starts, as a real request is.
    const incoming = new Request("http://localhost/x", { method: "POST" });
    const call = resolveSecret("token-a", "op://v/i/f");
    await untilInFlight();

    const rebuilt = withPeerAddress(incoming, "203.0.113.7");
    expect(rebuilt.headers.get("x-onecli-peer-ip")).toBe("203.0.113.7");
    expect(rebuilt instanceof Request).toBe(true);
    expect(new Headers() instanceof Headers).toBe(true);

    sdk.release!();
    await expect(call).resolves.toBe("secret");
  });

  it("keeps other requests on Node's own fetch and Response meanwhile", async () => {
    sdk.release = undefined;
    sdk.inside = undefined;
    const call = resolveSecret("token-a", "op://v/i/f");
    await untilInFlight();

    const res = await fetch(url);
    expect(res instanceof undiciResponse).toBe(false);
    expect(await res.text()).toBe("ok");

    sdk.release!();
    await call;
  });

  it("stays correct as overlapping SDK calls finish one by one", async () => {
    sdk.release = undefined;
    sdk.inside = undefined;
    const incoming = () => new Request(url);
    const early = [incoming(), incoming()];
    const first = resolveSecret("token-a", "op://v/i/f");
    await untilInFlight();
    const releaseFirst = sdk.release!;
    sdk.release = undefined;
    const second = resolveSecret("token-a", "op://v/i/g");
    await untilInFlight();

    releaseFirst();
    await first;
    // The first call has finished while the second is still in flight.
    expect(withPeerAddress(early[0]!, "198.51.100.1")).toBeInstanceOf(Request);

    sdk.release!();
    await second;
    expect(withPeerAddress(early[1]!, "198.51.100.1")).toBeInstanceOf(Request);
  });
});

describe("the SDK still gets one self-consistent undici", () => {
  it("builds Request/Headers/Response and fetches through undici inside a call", async () => {
    sdk.release = undefined;
    let view: SdkView | undefined;
    sdk.inside = async () => {
      const request = new Request(url, { method: "GET" });
      const headers = new Headers({ a: "b" });
      const response = await globalThis.fetch(request);
      expect(Request.prototype).toBe(undiciRequest.prototype);
      expect(Response.prototype).toBe(undiciResponse.prototype);
      expect(Headers.prototype).toBe(undiciHeaders.prototype);
      expect(Response.json({ ok: true })).toBeInstanceOf(undiciResponse);
      view = { request, headers, response };
      expect(await response.text()).toBe("ok");
    };
    const call = resolveSecret("token-a", "op://v/i/f");
    await untilInFlight();
    sdk.release!();
    await call;
    sdk.inside = undefined;

    expect(view!.request).toBeInstanceOf(undiciRequest);
    expect(view!.headers).toBeInstanceOf(undiciHeaders);
    expect(view!.response).toBeInstanceOf(undiciResponse);
    // The SDK's own `instanceof Response` check passes on what fetch returned.
    expect(view!.response instanceof Response).toBe(true);
  });

  it("builds Node's own classes again right after a call", () => {
    expect(new Request(url)).not.toBeInstanceOf(undiciRequest);
    expect(new Headers()).not.toBeInstanceOf(undiciHeaders);
    expect(Response.prototype === undiciResponse.prototype).toBe(false);
    expect(Response.json({ ok: true })).not.toBeInstanceOf(undiciResponse);
  });
});
