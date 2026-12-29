import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import type { AddressInfo } from "node:net";
import { Headers as UndiciHeaders, Request as UndiciRequest } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import {
  PEER_ADDRESS_HEADER,
  peerAddressMiddleware,
} from "./auth-peer-address";

/**
 * The peer step behind the real Node adapter the api-server runs on, while
 * undici's fetch classes are pinned the way a 1Password SDK call pins them.
 * The adapter hands the app its own lazy request objects, so a plain
 * `Request` built from the request isn't enough to prove this.
 */

let server: ServerType | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

const start = async (app: Hono): Promise<string> => {
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(info.port),
    );
  });
  return `http://127.0.0.1:${port}`;
};

describe("the peer step under @hono/node-server, while a 1Password call has undici pinned", () => {
  it("sets the peer address and keeps a JSON body", async () => {
    const app = new Hono();
    app.use(
      "*",
      peerAddressMiddleware(() => "198.51.100.7"),
    );
    app.post("*", async (c) =>
      c.json({
        peer: c.req.header(PEER_ADDRESS_HEADER),
        body: await c.req.json(),
      }),
    );
    const base = await start(app);

    const nodeFetch = globalThis.fetch;
    const saved = { Request: globalThis.Request, Headers: globalThis.Headers };
    globalThis.Request = UndiciRequest as unknown as typeof Request;
    globalThis.Headers = UndiciHeaders as unknown as typeof Headers;
    try {
      const res = await nodeFetch(`${base}/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [PEER_ADDRESS_HEADER]: "6.6.6.6",
        },
        body: JSON.stringify({ email: "walk@example.invalid" }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        peer: "198.51.100.7",
        body: { email: "walk@example.invalid" },
      });
    } finally {
      globalThis.Request = saved.Request;
      globalThis.Headers = saved.Headers;
    }
  });
});
