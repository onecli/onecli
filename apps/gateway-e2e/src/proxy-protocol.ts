import { connect as netConnect, type Socket } from "node:net";

/**
 * Writing a PROXY protocol v2 header in front of a connection, as a load
 * balancer does, so a test can say which client address the gateway should
 * see.
 */

const SIGNATURE = Buffer.from("\r\n\r\n\0\r\nQUIT\n", "binary");

/** A `PROXY` header naming an IPv4 client. */
export const proxyHeaderV4 = (clientIp: string, clientPort: number): Buffer => {
  const ip = clientIp.split(".").map((part) => Number.parseInt(part, 10));
  if (
    ip.length !== 4 ||
    ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  )
    throw new Error(`not an IPv4 address: ${clientIp}`);
  const body = Buffer.alloc(12);
  Buffer.from(ip).copy(body, 0);
  Buffer.from([10, 0, 0, 1]).copy(body, 4);
  body.writeUInt16BE(clientPort, 8);
  body.writeUInt16BE(10255, 10);
  const head = Buffer.from([0x21, 0x11, 0, 12]);
  return Buffer.concat([SIGNATURE, head, body]);
};

/** A `LOCAL` header: the load balancer's own connection, no client. */
export const localHeader = (): Buffer =>
  Buffer.concat([SIGNATURE, Buffer.from([0x20, 0x00, 0x00, 0x00])]);

export interface RawExchange {
  /** Everything the gateway sent before closing (or before `timeoutMs`). */
  readonly reply: string;
  /** Whether the gateway closed the connection. */
  readonly closed: boolean;
}

/**
 * Open a TCP connection, write `bytes`, and collect the reply until the
 * gateway closes or `timeoutMs` passes. For a request with
 * `Connection: close` the gateway closes once it has answered.
 */
export const rawExchange = (
  port: number,
  bytes: Buffer,
  timeoutMs = 5_000,
): Promise<RawExchange> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const socket: Socket = netConnect({ host: "127.0.0.1", port }, () => {
      socket.write(bytes);
    });
    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ reply: Buffer.concat(chunks).toString("utf8"), closed });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => finish(true));
    socket.on("close", () => finish(true));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // A reset after the gateway refused is still a close.
      if (error.code === "ECONNRESET" || error.code === "EPIPE") finish(true);
      else if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });

/** A plain `GET` for `path` on the gateway itself, closing after. */
export const plainGet = (path: string): Buffer =>
  Buffer.from(
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`,
  );

/**
 * A proxy request in absolute form for `url`, with the session's token,
 * closing after.
 */
export const plainProxyGet = (url: string, token: string): Buffer => {
  const target = new URL(url);
  const auth = Buffer.from(`x:${token}`).toString("base64");
  return Buffer.from(
    `GET ${url} HTTP/1.1\r\nHost: ${target.host}\r\nProxy-Authorization: Basic ${auth}\r\nConnection: close\r\n\r\n`,
  );
};
