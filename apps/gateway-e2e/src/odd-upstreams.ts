import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";

import { request } from "undici";

import { flattenHeaders, makeResponse, type HttpResponse } from "./http.js";

/**
 * Upstreams and a client the ordinary stub cannot be: one that takes a
 * request and never answers, one that starts on a port a scene chose
 * earlier, and a request whose body has no declared length.
 */

/** An upstream that accepts, reads the request and never answers. */
export interface SilentUpstream {
  /** `127.0.0.1:<port>`. */
  readonly authority: string;
  /** The connections it has taken. A call that was sent twice shows as two:
   * the gateway cannot reuse the connection it gave up on. */
  accepts(): number;
  close(): Promise<void>;
}

const portOf = (server: Server): number => {
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the upstream did not bind a TCP port");
  }
  return address.port;
};

export const startSilentUpstream = async (): Promise<SilentUpstream> => {
  let accepts = 0;
  const held: Socket[] = [];
  const server = createServer(() => {
    // It never answers: that is what the scene is about.
  });
  server.on("connection", (socket: Socket) => {
    accepts += 1;
    held.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    authority: `127.0.0.1:${String(portOf(server))}`,
    accepts: () => accepts,
    close: async () => {
      for (const socket of held) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

/** A plain upstream on a port the scene names. */
export interface LateUpstream {
  /** The body of each request it got, in order. */
  bodies(): ReadonlyArray<string>;
  close(): Promise<void>;
}

/**
 * Start a plain upstream on `port`, answering every request with `answer`.
 * For a scene whose upstream was not there a moment ago: the port is one
 * `freePort()` gave and the gateway already failed to dial.
 */
export const startUpstreamOn = async (
  port: number,
  answer: { readonly status: number; readonly body: string },
): Promise<LateUpstream> => {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    bodies: () => bodies,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/**
 * Start a plain upstream that answers every request with these bytes, as
 * `application/octet-stream`. For an answer that is not text.
 */
export const startBinaryUpstream = async (
  bytes: Buffer,
): Promise<{ readonly authority: string; close(): Promise<void> }> => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      });
      res.end(bytes);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    authority: `127.0.0.1:${String(portOf(server))}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/**
 * One address-form POST whose body is sent in chunks, with no
 * `content-length`: the gateway learns its size only by reading it.
 */
export const postChunked = async (
  gatewayOrigin: string,
  authority: string,
  path: string,
  token: string,
  body: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<HttpResponse> => {
  const res = await request(`${gatewayOrigin}/r/${authority}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: Readable.from([Buffer.from(body)]),
    headersTimeout: 200_000,
  });
  return makeResponse(
    res.statusCode,
    flattenHeaders(res.headers),
    await res.body.text(),
  );
};
