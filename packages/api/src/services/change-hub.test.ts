import { beforeEach, describe, expect, it, vi } from "vitest";
import { createChangeHub } from "./change-hub";
import type {
  ChangeHub,
  ChangeSubscriber,
  ListenForSignals,
} from "./change-hub";

/**
 * The hub: one listener for the process, and a signal heard by the
 * subscribers of its own organization and no other.
 */

type Handlers = Parameters<ListenForSignals>[0];

describe("createChangeHub", () => {
  let hub: ChangeHub;
  let started: Handlers[];
  const close = async () => undefined;

  const subscriber = () => ({
    vaultChanged: vi.fn<ChangeSubscriber["vaultChanged"]>(),
    resync: vi.fn<ChangeSubscriber["resync"]>(),
  });

  /** The listener the hub started. */
  const listener = (): Handlers => {
    const handlers = started.at(-1);
    if (!handlers) throw new Error("the hub is not listening");
    return handlers;
  };

  beforeEach(() => {
    started = [];
    hub = createChangeHub((handlers) => {
      started.push(handlers);
      return { close };
    });
  });

  it("listens only once somebody subscribes, and then once for everyone", () => {
    expect(started).toHaveLength(0);
    hub.subscribe("org-1", subscriber());
    hub.subscribe("org-2", subscriber());
    expect(started).toHaveLength(1);
  });

  it("a signal reaches every subscriber of its organization, and no other's", () => {
    const [first, second, other] = [subscriber(), subscriber(), subscriber()];
    hub.subscribe("org-1", first);
    hub.subscribe("org-1", second);
    hub.subscribe("org-2", other);

    listener().onSignal({ organizationId: "org-1", vaultId: "vault-1" });

    expect(first.vaultChanged.mock.calls).toEqual([["vault-1"]]);
    expect(second.vaultChanged.mock.calls).toEqual([["vault-1"]]);
    expect(other.vaultChanged).not.toHaveBeenCalled();
  });

  it("a signal for an organization nobody watches goes nowhere", () => {
    const watching = subscriber();
    hub.subscribe("org-1", watching);
    listener().onSignal({ organizationId: "org-9", vaultId: "vault-1" });
    expect(watching.vaultChanged).not.toHaveBeenCalled();
  });

  it("a subscriber that stopped hears nothing more, and the others still do", () => {
    const [gone, staying] = [subscriber(), subscriber()];
    const stop = hub.subscribe("org-1", gone);
    hub.subscribe("org-1", staying);
    stop();
    // Stopping twice takes nobody else out.
    stop();

    listener().onSignal({ organizationId: "org-1", vaultId: "vault-1" });
    listener().onListening();

    expect(gone.vaultChanged).not.toHaveBeenCalled();
    expect(gone.resync).not.toHaveBeenCalled();
    expect(staying.vaultChanged).toHaveBeenCalledOnce();
    expect(staying.resync).toHaveBeenCalledOnce();
  });

  it("an organization whose last subscriber left can be watched again", () => {
    const stop = hub.subscribe("org-1", subscriber());
    stop();
    const back = subscriber();
    hub.subscribe("org-1", back);
    // The first one's stop, called late, must not take the new one out.
    stop();

    listener().onSignal({ organizationId: "org-1", vaultId: "vault-1" });
    expect(back.vaultChanged).toHaveBeenCalledOnce();
  });

  it("each time it listens again, every subscriber is told to resync", () => {
    const [first, other] = [subscriber(), subscriber()];
    hub.subscribe("org-1", first);
    hub.subscribe("org-2", other);

    listener().onListening();
    listener().onListening();

    expect(first.resync).toHaveBeenCalledTimes(2);
    expect(other.resync).toHaveBeenCalledTimes(2);
  });

  it("a listener that cannot start is tried again by the next subscriber", () => {
    let fails = true;
    const flaky = createChangeHub((handlers) => {
      if (fails) throw new Error("no database to listen on");
      started.push(handlers);
      return { close };
    });
    expect(() => flaky.subscribe("org-1", subscriber())).toThrow(
      "no database to listen on",
    );
    fails = false;
    flaky.subscribe("org-1", subscriber());
    expect(started).toHaveLength(1);
  });
});
