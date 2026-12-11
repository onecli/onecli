"use client";

import { useState } from "react";
import { newIdempotencyKey } from "@/lib/api/idempotency-key";

/** One try at adding a key: what was sent, and its Idempotency-Key. */
interface Attempt {
  sent: string;
  idempotencyKey: string;
}

/**
 * Sends an add, one try at a time. Trying the same thing again repeats its
 * Idempotency-Key, so a second click or a retry after a lost answer adds
 * one service. `onBusy` says a call is running, so the dialog does not close
 * under it.
 *
 * `send(payload, run)` gives `run` the key for `payload` and resolves with
 * what was made, or `undefined` when refused: the refusal is the screen's
 * mutation's error, drawn by the form that sent it.
 */
export const useAddAttempt = (onBusy: (busy: boolean) => void) => {
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  return async <T>(
    payload: unknown,
    run: (idempotencyKey: string) => Promise<T>,
  ): Promise<T | undefined> => {
    const sent = JSON.stringify(payload);
    const mine =
      attempt?.sent === sent
        ? attempt
        : { sent, idempotencyKey: newIdempotencyKey() };
    setAttempt(mine);
    onBusy(true);
    try {
      const made = await run(mine.idempotencyKey);
      // It holds the key that was sent. It is not needed any more.
      setAttempt(null);
      return made;
    } catch {
      return undefined;
    } finally {
      onBusy(false);
    }
  };
};
