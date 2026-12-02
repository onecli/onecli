import { createServer } from "node:net";

/**
 * A port nothing listens on now, for a gateway listener the test names by
 * number. Another process can take it between this answer and the gateway's
 * bind; the gateway then stops at boot with "binding the ... port", a loud
 * failure rather than a wrong result.
 */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => {
        resolve(port);
      });
    });
  });
