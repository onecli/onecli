import {
  listenForChanges,
  type ChangeListener,
  type ChangeSignal,
} from "../lib/change-listener";

/**
 * Who hears a change signal: the open streams of each organization.
 *
 * One listener for the whole process (`lib/change-listener.ts`), started
 * by the first subscriber and kept until the process ends, so a process
 * nobody ever watched holds no extra connection. A signal goes to the
 * subscribers of its own organization and to no other. That is a first cut
 * only, on an id the signal itself names: each subscriber still asks the
 * database what its caller may see (`change-feed.ts`).
 */

export interface ChangeSubscriber {
  /** A vault of the subscriber's organization has requests to read again. */
  vaultChanged(vaultId: string): void;
  /** Signals may have been missed: everything is to be read again. */
  resync(): void;
}

export interface ChangeHub {
  /** Starts hearing an organization's signals. Returns how to stop. */
  subscribe(organizationId: string, subscriber: ChangeSubscriber): () => void;
}

/** How the hub listens: `listenForChanges`, with its database chosen. */
export type ListenForSignals = (handlers: {
  onSignal: (signal: ChangeSignal) => void;
  onListening: () => void;
}) => ChangeListener;

export const createChangeHub = (listen: ListenForSignals): ChangeHub => {
  const byOrganization = new Map<string, Set<ChangeSubscriber>>();
  let listener: ChangeListener | null = null;

  const start = () =>
    listen({
      onSignal: ({ organizationId, vaultId }) => {
        for (const subscriber of byOrganization.get(organizationId) ?? [])
          subscriber.vaultChanged(vaultId);
      },
      // Whatever was sent while nobody listened is gone, for everyone.
      onListening: () => {
        for (const subscribers of byOrganization.values())
          for (const subscriber of subscribers) subscriber.resync();
      },
    });

  return {
    subscribe: (organizationId, subscriber) => {
      listener ??= start();
      const subscribers = byOrganization.get(organizationId) ?? new Set();
      byOrganization.set(organizationId, subscribers.add(subscriber));
      return () => {
        subscribers.delete(subscriber);
        // Only this set: the organization may have a newer one by now.
        if (
          subscribers.size === 0 &&
          byOrganization.get(organizationId) === subscribers
        )
          byOrganization.delete(organizationId);
      };
    },
  };
};

let shared: ChangeHub | null = null;

/**
 * The process's own hub, listening on the database the API reads. The URL
 * is read when the first stream opens, not when this file loads: a
 * deployment may build it from parts as the database client loads.
 */
export const changeHub = (): ChangeHub =>
  (shared ??= createChangeHub((handlers) => {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl)
      throw new Error("DATABASE_URL is not set: nothing to listen on.");
    return listenForChanges({ databaseUrl, ...handlers });
  }));
