import { rmSync } from "node:fs";

import { test } from "vitest";

import { useApiServices } from "./api.js";
import { createTestDatabase, type TestDatabase } from "./db.js";
import { e2eConfig, type E2EConfig } from "./env.js";
import { seedWorld, type WorldSpec } from "./fixtures.js";
import {
  startGateway,
  type GatewayHandle,
  type GatewayOptions,
} from "./gateway.js";
import { newTestIds, type TestIds } from "./ids.js";
import { savePermissions } from "./permissions.js";
import type { TlsLimits } from "./tls-limits.js";
import {
  startStubUpstream,
  type StubUpstream,
  type WebSocketStubUpstream,
} from "./upstream.js";

/** What a scenario body is handed. */
export interface Cx {
  readonly ids: TestIds;
  readonly db: TestDatabase;
  readonly config: E2EConfig;
  /** Seed this test's fixtures. Ids always come from `ids`, never the caller. */
  seed(spec?: WorldSpec): Promise<void>;
  /** A stub origin server on 127.0.0.1. Closed automatically. */
  upstream(): Promise<StubUpstream>;
  /** An HTTPS stub, which the MITM path needs: it always dials over TLS.
   *  `limits` holds it to some key-exchange groups or versions. */
  upstreamTls(limits?: TlsLimits): Promise<StubUpstream>;
  /** An HTTPS stub that also accepts WebSocket upgrades. */
  upstreamWs(limits?: TlsLimits): Promise<WebSocketStubUpstream>;
  /** Start a gateway against this test's database. Stopped automatically. */
  startGateway(
    options?: Omit<GatewayOptions, "databaseUrl" | "config">,
  ): Promise<GatewayHandle>;
}

/** The database of every scenario this worker has run. */
const earlierDatabases = new Set<string>();

/**
 * The suite's single entry point.
 *
 * Centralising setup and teardown here means the skip guard, the fixture
 * lifecycle and the on-failure diagnostics are written once rather than
 * copy-pasted per test — which is exactly how the suite this replaces ended up
 * with the same ten-line skip preamble duplicated eight times, and all eight
 * silently disabled.
 */
export const scenario = (
  name: string,
  body: (cx: Cx) => Promise<void>,
  /** For a scene that must wait longer than the suite's test timeout. */
  timeoutMs?: number,
): void => {
  const config = e2eConfig();
  if (config === null) {
    test.skip(name, () => undefined);
    return;
  }

  test(
    name,
    async () => {
      // A scenario that left its database's address set would have the
      // api's services of this one talk to a dropped database.
      const left = process.env.DATABASE_URL;
      if (left !== undefined && earlierDatabases.has(left)) {
        throw new Error(
          "DATABASE_URL still names an earlier scenario's database",
        );
      }
      const ids = newTestIds();
      const db = await createTestDatabase(ids, config);
      earlierDatabases.add(db.url);
      const started: GatewayHandle[] = [];
      const upstreams: StubUpstream[] = [];

      const cx: Cx = {
        ids,
        db,
        config,
        seed: async (spec) => {
          await seedWorld(db.prisma, ids, spec);
          const write = spec?.connectionPermissions;
          if (write === undefined) return;
          const first = spec?.appConnections?.[0];
          if (first === undefined || spec?.permitAll === true) {
            throw new Error(
              "connectionPermissions: needs an app connection, and no permitAll",
            );
          }
          await useApiServices(cx);
          await savePermissions(
            cx,
            ids.vault,
            {
              table: "connection",
              id: `${ids.vault}-conn-0`,
              provider: first.provider,
            },
            write,
          );
        },
        upstream: async () => {
          const stub = await startStubUpstream();
          upstreams.push(stub);
          return stub;
        },
        upstreamTls: async (limits) => {
          const stub = await startStubUpstream({ tls: true, limits });
          upstreams.push(stub);
          return stub;
        },
        upstreamWs: async (limits) => {
          const stub = await startStubUpstream({
            tls: true,
            websocket: true,
            limits,
          });
          upstreams.push(stub);
          return stub;
        },
        startGateway: async (options) => {
          const handle = await startGateway({
            ...options,
            databaseUrl: db.url,
            config,
          });
          started.push(handle);
          return handle;
        },
      };

      try {
        await body(cx);
      } catch (error) {
        // A black-box failure is unreadable without the child's own account of
        // what happened, so attach it rather than making anyone re-run by hand.
        const logs = started
          .map((g, i) => `--- gateway #${String(i + 1)} ---\n${g.logs()}`)
          .join("\n");
        if (logs !== "") {
          const detail = error instanceof Error ? error.message : String(error);
          // Keep the original as `cause` so the real stack is not lost.
          throw new Error(
            `${detail}\n\n${logs}\n--- database: ${db.name} ---`,
            {
              cause: error,
            },
          );
        }
        throw error;
      } finally {
        // Two waves, gateways first: a stub's close() calls
        // closeAllConnections(), which would yank sockets out from under a
        // gateway that is still draining and turn every teardown into a storm of
        // upstream resets. allSettled, not all, in both waves: a single
        // rejection would skip everything below it and strand a database: the
        // same shape as the leak this teardown was written to prevent.
        await Promise.allSettled(started.map((g) => g.stop()));
        await Promise.allSettled(upstreams.map((u) => u.close()));
        try {
          // Deduplicated: the CA-persistence test deliberately runs two gateways
          // over one data dir, and it must survive until both have stopped.
          for (const dir of new Set(started.map((g) => g.dataDir))) {
            rmSync(dir, { recursive: true, force: true });
          }
        } finally {
          // The database is the one resource another test can collide with, so
          // it is dropped no matter how the rest of teardown went.
          await db.drop();
        }
      }
    },
    timeoutMs,
  );
};
