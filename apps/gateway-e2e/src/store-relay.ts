import { connect, createServer, type Socket } from "node:net";

/**
 * A relay in front of the suite's shared store, which a scene can cut. To
 * the one gateway that was given the relay's address its store stops
 * answering, as in an outage: the live connections end and new ones are
 * ended as they come. Never the shared store stopped: every file runs
 * against the same one.
 */
export interface StoreRelay {
  /** What a gateway is given in place of the store's own address. */
  readonly url: string;
  /** End every connection, and every new one as it comes. */
  cut(): void;
  /** Let connections through again. */
  mend(): void;
  close(): Promise<void>;
}

export const startStoreRelay = async (
  storeHost: string,
  storePort: number,
): Promise<StoreRelay> => {
  let open = true;
  const live = new Set<Socket>();
  const server = createServer((client) => {
    if (!open) {
      client.destroy();
      return;
    }
    const store = connect(storePort, storeHost);
    for (const socket of [client, store]) {
      live.add(socket);
      // One side ending ends the other: half a connection relays nothing.
      socket.on("error", () => undefined);
      socket.on("close", () => {
        live.delete(socket);
        client.destroy();
        store.destroy();
      });
    }
    client.pipe(store);
    store.pipe(client);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the store relay has no port");
  }
  const endAll = (): void => {
    for (const socket of live) socket.destroy();
  };
  return {
    url: `redis://127.0.0.1:${String(address.port)}`,
    cut: () => {
      open = false;
      endAll();
    },
    mend: () => {
      open = true;
    },
    close: () =>
      new Promise((resolve) => {
        endAll();
        server.close(() => {
          resolve();
        });
      }),
  };
};
