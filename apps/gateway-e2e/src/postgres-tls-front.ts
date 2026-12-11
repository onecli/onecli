import { rmSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

import type { TlsLimits } from "./tls-limits.js";
import { selfSignedCert } from "./upstream.js";

/**
 * TLS in front of a plain PostgreSQL server.
 *
 * The suite's own database speaks plain TCP, so the gateway's connection to
 * it (`DATABASE_URL`) never does a TLS handshake a test could look at. This
 * answers the PostgreSQL `SSLRequest`, ends TLS held to `limits`, and passes
 * the session on to the real server: a gateway that boots through it has
 * completed a handshake inside those limits.
 */
export interface PostgresTlsFront {
  /** The port on 127.0.0.1 to name in a `DATABASE_URL` with `sslmode=require`. */
  readonly port: number;
  /** The TLS handshakes completed so far. */
  handshakes(): number;
  close(): Promise<void>;
}

/** The eight bytes a PostgreSQL client opens with to ask for TLS: its
 *  length, then the request code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);

export const startPostgresTlsFront = async (
  server: { readonly host: string; readonly port: number },
  limits: TlsLimits,
): Promise<PostgresTlsFront> => {
  const pair = selfSignedCert();
  const secureContext = createSecureContext({
    key: pair.key,
    cert: pair.cert,
    ...limits,
  });
  const open = new Set<Socket>();
  let handshakes = 0;

  /** Track a socket until it closes, and swallow its error: a gateway that
   *  is stopped mid-session resets its connections. */
  const track = <S extends Socket>(socket: S): S => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    socket.on("error", () => undefined);
    return socket;
  };

  const front = createServer((client) => {
    track(client);
    const onReadable = (): void => {
      const request: unknown = client.read(SSL_REQUEST.length);
      if (!Buffer.isBuffer(request)) return;
      client.off("readable", onReadable);
      if (!request.equals(SSL_REQUEST)) {
        client.destroy();
        return;
      }
      client.write("S");
      const secure = new TLSSocket(client, { isServer: true, secureContext });
      secure.on("error", () => client.destroy());
      secure.once("secure", () => {
        handshakes += 1;
        const session = track(connect(server.port, server.host));
        secure.pipe(session).pipe(secure);
        session.once("close", () => client.destroy());
        client.once("close", () => session.destroy());
      });
    };
    client.on("readable", onReadable);
  });

  await new Promise<void>((resolve, reject) => {
    front.once("error", reject);
    front.listen(0, "127.0.0.1", resolve);
  });
  const address = front.address();
  if (address === null || typeof address === "string") {
    throw new Error("the PostgreSQL TLS front has no TCP address");
  }

  return {
    port: address.port,
    handshakes: () => handshakes,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy();
        front.close(() => {
          rmSync(pair.dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
};
