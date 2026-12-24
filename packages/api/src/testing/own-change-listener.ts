import { vi } from "vitest";
import type { ChangeListener, ListenForChanges } from "../lib/change-listener";

/**
 * Lets a test close the listener the app's own hub starts. The server keeps
 * its listener until the process ends, and a test file goes on to drop the
 * database it listens on.
 *
 * Call it before the first stream opens, in the module graph the app was
 * loaded in. The answer closes every listener started since, and puts the
 * module back. `connect` stands in for how a connection is made.
 */
export const ownChangeListener = async (
  connect?: ListenForChanges["connect"],
): Promise<() => Promise<void>> => {
  const listeners = await import("../lib/change-listener");
  const listen = listeners.listenForChanges;
  const started: ChangeListener[] = [];
  const spy = vi
    .spyOn(listeners, "listenForChanges")
    .mockImplementation((options) => {
      const listener = listen({ ...options, ...(connect && { connect }) });
      started.push(listener);
      return listener;
    });
  return async () => {
    spy.mockRestore();
    await Promise.all(started.map((listener) => listener.close()));
  };
};
