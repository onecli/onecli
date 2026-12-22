import { PrismaClient } from "@prisma/client";

import type { Cx } from "./scenario.js";

/**
 * Refuse new connections to this scenario's database and end the live ones.
 * To the gateway its pool can no longer reach its database, as in an outage.
 * Never the shared server stopped: every file runs against the same
 * Postgres. Run from the admin database: Postgres refuses to disallow
 * connections to the database a session is connected to.
 */
export const takeDatabaseOffline = async (cx: Cx): Promise<void> => {
  await cx.db.prisma.$disconnect();
  const admin = new PrismaClient({
    datasourceUrl: cx.config.adminDatabaseUrl,
  });
  try {
    await admin.$executeRawUnsafe(
      `ALTER DATABASE "${cx.db.name}" WITH ALLOW_CONNECTIONS false`,
    );
    await admin.$executeRawUnsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = '${cx.db.name}'`,
    );
  } finally {
    await admin.$disconnect();
  }
};
