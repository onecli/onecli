import {
  getProductEvents,
  type ConnectingService,
  type ServiceConnect,
  type ServiceConnectFailure,
} from "../providers/hooks/product-events";
import { ServiceError } from "./errors";

export const EXCHANGE_FAILED: ServiceConnectFailure = {
  stage: "exchange",
  code: "exchange_failed",
};
export const NOT_CONFIGURED: ServiceConnectFailure = {
  stage: "exchange",
  code: "not_configured",
};
export const CREDENTIAL_REJECTED: ServiceConnectFailure = {
  stage: "verify",
  code: "credential_rejected",
};
export const SAVE_FAILED: ServiceConnectFailure = {
  stage: "save",
  code: "save_failed",
};

/** A key as its service: an LLM key by its provider, any other by its host. */
export const keyConnecting = (key: {
  type: string;
  hostPattern: string;
}): ConnectingService =>
  key.type === "generic" ? { host: key.hostPattern } : { app: key.type };

export interface ServiceConnectReport {
  /** The new service is stored, by the last step that ran. */
  connected(): void;
  /** A service that was there is stored again. */
  reconnected(): void;
  failed(failure: ServiceConnectFailure): void;
  /** Runs one step of the connect. When it throws, `failure` is reported and
   *  the error goes on to the caller as it was. */
  during<T>(
    failure: ServiceConnectFailure,
    step: () => T | Promise<T>,
  ): Promise<T>;
}

/** A malformed request is not a try at connecting, so it is not a failure. */
const isMalformedRequest = (err: unknown): boolean =>
  err instanceof ServiceError && err.code === "BAD_REQUEST";

/**
 * Tells the build how one connect went. Null, or no known person, reports
 * nothing. A new service calls `connected`, any other `reconnected`.
 */
export const serviceConnectReport = (
  attempt: (Omit<ServiceConnect, "userId"> & { userId: string | null }) | null,
): ServiceConnectReport => {
  const userId = attempt?.userId;
  const connect = attempt && userId ? { ...attempt, userId } : null;
  const failed = (failure: ServiceConnectFailure) => {
    if (connect) getProductEvents().serviceConnectFailed(connect, failure);
  };
  let stepBegan: Date | null = null;
  return {
    connected: () => {
      if (connect)
        getProductEvents().serviceConnected(connect, stepBegan ?? new Date());
    },
    reconnected: () => {
      if (connect) getProductEvents().serviceReconnected(connect);
    },
    failed,
    during: async (failure, step) => {
      stepBegan = new Date();
      try {
        return await step();
      } catch (err) {
        if (!isMalformedRequest(err)) failed(failure);
        throw err;
      }
    },
  };
};
